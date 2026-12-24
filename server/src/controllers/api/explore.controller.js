import { Op, literal } from "sequelize";
import Post from "../../models/Post.js";
import User from "../../models/User.js";
import Hashtag from "../../models/Hashtag.js";
import HashtagUsage from "../../models/HashtagUsage.js";
import Block from "../../models/Block.js";
import Follower from "../../models/Follower.js";
import { injectIsLikedFlag } from "../../utils/postHelpers.js";
import redisClient from "../../config/redis.js";

// ========================================
// FEED ENGINE CONSTANTS
// ========================================
const ENGAGED_POOL_LIMIT = 90;
const FRESH_POOL_LIMIT = 60;
const MAX_SEEN_IDS = 120;
const LAST_TOP_GUARD_COUNT = 6;
const SEEN_STATE_TTL_SECONDS = 1800; // 30 minutes
const SESSION_SNAPSHOT_TTL_SECONDS = 900; // 15 minutes

// ========================================
// HELPER UTILITIES (IN-MEMORY, < 1ms)
// ========================================
const fisherYatesShuffle = (items) => {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
};

const computeDynamicScore = (post, nowMs) => {
  const likes = Number(post.likesCount) || 0;
  const comments = Number(post.commentsCount) || 0;
  const shares = Number(post.sharesCount) || 0;
  const engagement = (likes * 4) + (comments * 6) + (shares * 8);

  const createdMs = post.createdAt ? new Date(post.createdAt).getTime() : nowMs;
  const ageHours = Math.max(0, (nowMs - createdMs) / 3600000);

  // Time-decay gravity score with ±30% controlled jitter for fresh ordering
  const baseGravity = (engagement + 5) / Math.pow(ageHours + 2, 1.15);
  const jitter = 0.7 + (Math.random() * 0.6);
  return baseGravity * jitter;
};

const applyCreatorDiversity = (posts) => {
  if (posts.length <= 2) return posts;

  const remaining = [...posts];
  const diversified = [];
  let lastAuthorId = null;

  while (remaining.length > 0) {
    let pickIndex = remaining.findIndex((p) => {
      const authorId = String(p.userId || p.author?.id || "");
      return authorId && authorId !== lastAuthorId;
    });

    if (pickIndex === -1) pickIndex = 0;

    const [picked] = remaining.splice(pickIndex, 1);
    diversified.push(picked);
    lastAuthorId = String(picked.userId || picked.author?.id || "");
  }

  return diversified;
};

const safeRedisGetJson = async (key, fallback = null) => {
  if (!redisClient?.isReady || !key) return fallback;
  try {
    const raw = await redisClient.get(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (err) {
    console.error(`⚠️ Redis GET warning (${key}):`, err.message);
    return fallback;
  }
};

const safeRedisSetJson = (key, ttlSeconds, value) => {
  if (!redisClient?.isReady || !key) return;
  redisClient
    .setEx(key, ttlSeconds, JSON.stringify(value))
    .catch((err) => console.error(`⚠️ Redis SETEX warning (${key}):`, err.message));
};

const formatPost = (post) => ({
  id: post.id,
  type: post.type,
  caption: post.caption,
  content: post.content,
  mediaUrls: post.mediaUrls || [],
  thumbnail: post.thumbnail || null,
  duration: post.duration || 0,
  createdAt: post.createdAt,
  likesCount: post.likesCount || 0,
  commentsCount: post.commentsCount || 0,
  viewsCount: post.viewsCount || 0,
  sharesCount: post.sharesCount || 0,
  user: post.author
});

// ========================================
// MAIN CONTROLLER: GET EXPLORE FEED
// ========================================
export const getExploreFeed = async (req, res) => {
  try {
    // Prevent stale/cached Explore responses after post deletion or refresh
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");

    const userId = req.user?.id;
    const now = new Date();
    const nowMs = now.getTime();

    // Sanitized Pagination (protects against oversized limit abuse)
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 15));
    const offset = (page - 1) * limit;

    // ========================================
    // 1. PARALLEL EXCLUSION FETCH (Blocked + Following + Self)
    // ========================================
    let excludeUserIds = [];

    if (userId) {
      const [blocked, myFollowing] = await Promise.all([
        Block.findAll({
          where: {
            [Op.or]: [{ blockerId: userId }, { blockedId: userId }]
          },
          attributes: ["blockerId", "blockedId"],
          raw: true
        }),
        Follower.findAll({
          where: { followerId: userId, status: "accepted" },
          attributes: ["followingId"],
          raw: true
        })
      ]);

      const blockedIds = blocked.map((b) =>
        String(b.blockerId) === String(userId) ? b.blockedId : b.blockerId
      );
      const followingIds = myFollowing.map((f) => f.followingId);

      excludeUserIds = [...new Set([...blockedIds, ...followingIds, userId])];
    }

    const userExclusionCondition =
      excludeUserIds.length > 0 ? { [Op.notIn]: excludeUserIds } : undefined;

    const activeAuthorInclude = {
      model: User,
      as: "author",
      attributes: ["id", "name", "profilePhoto", "isVerified"],
      where: { isPrivate: false, isDeactivated: false },
      required: true
    };

    const baseTrendingWhere = {
      status: "active",
      ...(userExclusionCondition && { userId: userExclusionCondition }),
      [Op.or]: [
        { isSaved: true },
        { expiresAt: { [Op.gt]: now } }
      ]
    };

    const scoreLiteral = literal(
      `((COALESCE("Post"."likesCount", 0) * 4) + (COALESCE("Post"."commentsCount", 0) * 6) + (COALESCE("Post"."sharesCount", 0) * 8))`
    );

    const stateKey = userId ? `explore:state:${userId}` : null;
    const sessionKey = userId ? `explore:session:${userId}` : null;

    // ========================================
    // 2. TRENDING POSTS (Fresh Rotation on Page 1, Consistent Infinite Scroll on Page > 1)
    // ========================================
    let trendingPosts = [];
    let page1FreshPool = [];
    let hasMore = false;

    if (page === 1) {
      // Load user's recent seen state & candidate pools in parallel
      const [savedState, engagedPool, freshPool] = await Promise.all([
        safeRedisGetJson(stateKey, { seenIds: [], lastTopIds: [] }),
        Post.findAll({
          where: baseTrendingWhere,
          include: [activeAuthorInclude],
          attributes: { include: [[scoreLiteral, "score"]] },
          order: [[literal("score"), "DESC"], ["createdAt", "DESC"]],
          limit: ENGAGED_POOL_LIMIT
        }),
        Post.findAll({
          where: baseTrendingWhere,
          include: [activeAuthorInclude],
          order: [["createdAt", "DESC"]],
          limit: FRESH_POOL_LIMIT
        })
      ]);

      page1FreshPool = freshPool;

      // Merge & deduplicate candidate pools
      const poolMap = new Map();
      for (const post of [...engagedPool, ...freshPool]) {
        const key = String(post.id);
        if (!poolMap.has(key)) {
          poolMap.set(key, post);
        }
      }
      const candidatePool = Array.from(poolMap.values());

      const seenIds = Array.isArray(savedState?.seenIds) ? savedState.seenIds.map(String) : [];
      const lastTopIds = Array.isArray(savedState?.lastTopIds) ? savedState.lastTopIds.map(String) : [];
      const seenSet = new Set(seenIds);
      const lastTopSet = new Set(lastTopIds);

      // Partition into Unseen vs Seen
      const unseenPosts = [];
      const seenPosts = [];
      for (const post of candidatePool) {
        if (seenSet.has(String(post.id))) {
          seenPosts.push(post);
        } else {
          unseenPosts.push(post);
        }
      }

      // Rank unseen posts with gravity + jitter
      const scoredUnseen = unseenPosts
        .map((post) => ({ post, rank: computeDynamicScore(post, nowMs) }))
        .sort((a, b) => b.rank - a.rank)
        .map((item) => item.post);

      // Shuffle seen posts while demoting immediate previous top posts
      const seenRegular = fisherYatesShuffle(
        seenPosts.filter((p) => !lastTopSet.has(String(p.id)))
      );
      const seenPreviousTop = fisherYatesShuffle(
        seenPosts.filter((p) => lastTopSet.has(String(p.id)))
      );

      // Combine + enforce creator diversity so same author doesn't clump together
      const orderedPool = applyCreatorDiversity([
        ...scoredUnseen,
        ...seenRegular,
        ...seenPreviousTop
      ]);

      trendingPosts = orderedPool.slice(0, limit);
      hasMore = orderedPool.length > limit;

      // Persist session snapshot & updated seen state (non-blocking)
      if (userId && orderedPool.length > 0) {
        const orderedPoolIds = orderedPool.map((p) => p.id);
        const servedPageIds = trendingPosts.map((p) => String(p.id));

        safeRedisSetJson(sessionKey, SESSION_SNAPSHOT_TTL_SECONDS, orderedPoolIds);

        // If unseen pool is exhausted, start a fresh rotation cycle anchored on current page
        const nextSeenIds =
          unseenPosts.length < limit
            ? servedPageIds
            : [...new Set([...seenIds, ...servedPageIds])].slice(-MAX_SEEN_IDS);

        safeRedisSetJson(stateKey, SEEN_STATE_TTL_SECONDS, {
          seenIds: nextSeenIds,
          lastTopIds: servedPageIds.slice(0, LAST_TOP_GUARD_COUNT)
        });
      }
    } else {
      // PAGE > 1: Read consistent snapshot from Redis to guarantee zero duplicates
      const sessionIds = await safeRedisGetJson(sessionKey, null);

      if (Array.isArray(sessionIds) && offset < sessionIds.length) {
        const pageIds = sessionIds.slice(offset, offset + limit);

        if (pageIds.length > 0) {
          const fetchedPosts = await Post.findAll({
            where: {
              ...baseTrendingWhere,
              id: { [Op.in]: pageIds }
            },
            include: [activeAuthorInclude]
          });

          // Preserve exact snapshot sequence & filter out any post deleted mid-scroll
          const postById = new Map(fetchedPosts.map((p) => [String(p.id), p]));
          trendingPosts = pageIds
            .map((id) => postById.get(String(id)))
            .filter(Boolean);

          // Track scrolled posts as seen too
          if (userId && trendingPosts.length > 0) {
            const savedState = await safeRedisGetJson(stateKey, { seenIds: [], lastTopIds: [] });
            const existingSeen = Array.isArray(savedState?.seenIds) ? savedState.seenIds.map(String) : [];
            const newlySeen = trendingPosts.map((p) => String(p.id));
            safeRedisSetJson(stateKey, SEEN_STATE_TTL_SECONDS, {
              seenIds: [...new Set([...existingSeen, ...newlySeen])].slice(-MAX_SEEN_IDS),
              lastTopIds: Array.isArray(savedState?.lastTopIds) ? savedState.lastTopIds : []
            });
          }
        }

        hasMore =
          offset + limit < sessionIds.length ||
          (sessionIds.length >= ENGAGED_POOL_LIMIT && trendingPosts.length === limit);
      } else {
        // Deep scroll beyond snapshot pool (or Redis fallback)
        const alreadyInSession = Array.isArray(sessionIds) ? sessionIds : [];
        const fallbackOffset = alreadyInSession.length > 0
          ? Math.max(0, offset - alreadyInSession.length)
          : offset;

        trendingPosts = await Post.findAll({
          where: {
            ...baseTrendingWhere,
            ...(alreadyInSession.length > 0 && { id: { [Op.notIn]: alreadyInSession } })
          },
          include: [activeAuthorInclude],
          attributes: { include: [[scoreLiteral, "score"]] },
          order: [[literal("score"), "DESC"], ["createdAt", "DESC"]],
          limit,
          offset: fallbackOffset
        });

        hasMore = trendingPosts.length === limit;
      }
    }

    // ========================================
    // 3. PAGE 1 EXCLUSIVE DATA (Reuses freshPool — Zero Redundant Query)
    // ========================================
    let recentPosts = [];
    let trendingHashtagPosts = [];
    let suggestedCreators = [];

    if (page === 1) {
      // Reuse already-fetched freshPool (already filtered for active + non-expired + public)
      const recentPool = page1FreshPool.slice(0, 20);

      const [hashtags, creatorPool] = await Promise.all([
        Hashtag.findAll({
          order: [["postsCount", "DESC"]],
          limit: 5
        }),
        User.findAll({
          where: {
            isDeactivated: false,
            isPrivate: false,
            ...(userExclusionCondition && { id: userExclusionCondition })
          },
          attributes: ["id", "name", "profilePhoto", "isVerified"],
          order: [["isVerified", "DESC"], ["createdAt", "DESC"]],
          limit: 20
        })
      ]);

      // Keep top 2 newest fresh, shuffle remaining recent pool for visible refresh feel
      if (recentPool.length > 2) {
        const pinnedNewest = fisherYatesShuffle(recentPool.slice(0, 3));
        const shuffledRest = fisherYatesShuffle(recentPool.slice(3));
        recentPosts = applyCreatorDiversity([...pinnedNewest, ...shuffledRest]).slice(0, 10);
      } else {
        recentPosts = recentPool;
      }

      // Shuffle suggested creators pool so recommendations rotate on refresh
      suggestedCreators = fisherYatesShuffle(creatorPool).slice(0, 10);

      // Parallelize hashtag usage queries (with active + non-expired guard)
      trendingHashtagPosts = await Promise.all(
        hashtags.map(async (hashtag) => {
          const usages = await HashtagUsage.findAll({
            where: { hashtagId: hashtag.id },
            include: [{
              model: Post,
              as: "post",
              where: baseTrendingWhere,
              required: true,
              include: [activeAuthorInclude]
            }],
            limit: 10
          });

          const activeHashtagPosts = fisherYatesShuffle(
            usages
              .filter((u) => u.post && u.post.status === "active")
              .map((u) => u.post)
          ).slice(0, 6);

          return {
            hashtag: hashtag.name,
            postsCount: hashtag.postsCount,
            posts: activeHashtagPosts
          };
        })
      );
    }

    // ========================================
    // 4. FORMAT & INJECT IS_LIKED (Single Batched DB Call)
    // ========================================
    const formattedTrendingRaw = trendingPosts.map(formatPost);
    const formattedRecentRaw = recentPosts.map(formatPost);
    const formattedHashtagRaw = page === 1
      ? trendingHashtagPosts.map((group) => ({
          ...group,
          posts: group.posts.map(formatPost)
        }))
      : [];

    const uniquePostsMap = new Map();
    for (const p of formattedTrendingRaw) uniquePostsMap.set(String(p.id), p);
    for (const p of formattedRecentRaw) uniquePostsMap.set(String(p.id), p);
    for (const group of formattedHashtagRaw) {
      for (const p of group.posts) uniquePostsMap.set(String(p.id), p);
    }

    const uniquePostsList = Array.from(uniquePostsMap.values());
    const enrichedList = uniquePostsList.length
      ? await injectIsLikedFlag(uniquePostsList, userId)
      : [];
    const enrichedById = new Map(enrichedList.map((p) => [String(p.id), p]));

    const applyEnriched = (p) => {
      const enriched = enrichedById.get(String(p.id));
      return enriched ? { ...enriched } : p;
    };

    const formattedTrendingPosts = formattedTrendingRaw.map(applyEnriched);
    const formattedRecentPosts = formattedRecentRaw.map(applyEnriched);
    const formattedTrendingHashtagPosts = formattedHashtagRaw.map((group) => ({
      ...group,
      posts: group.posts.map(applyEnriched)
    }));

    // ========================================
    // 5. FINAL RESPONSE (100% Backward Compatible)
    // ========================================
    return res.json({
      success: true,
      explore: {
        trendingPosts: formattedTrendingPosts,
        recentPosts: formattedRecentPosts,
        trendingHashtagPosts: formattedTrendingHashtagPosts,
        suggestedCreators
      },
      pagination: {
        currentPage: page,
        hasMore
      }
    });

  } catch (error) {
    console.error("🔥 EXPLORE ERROR:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load explore"
    });
  }
};