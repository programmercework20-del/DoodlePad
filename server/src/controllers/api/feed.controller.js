import { Op } from "sequelize";
import { performance } from "perf_hooks";
import { User, Follower } from "../../models/index.js";
import Post from "../../models/Post.js";
import Ad from "../../models/Ad.js";
import Block from "../../models/Block.js";
import Hashtag from "../../models/Hashtag.js";
import HashtagUsage from "../../models/HashtagUsage.js";
import { calculateFeedScore } from "../../utils/feedRanking.js";
import redisClient from "../../config/redis.js";
import asyncHandler from "../../utils/asyncHandler.js";
import { injectIsLikedFlag } from "../../utils/postHelpers.js";

const formatFeedPost = (post) => {
  let parsedPaths = [];
  if (post.type === "doodle" && post.content) {
    try { parsedPaths = JSON.parse(post.content); } catch { parsedPaths = []; }
  }

  return {
    id: post.id,
    type: post.type,
    caption: post.caption,
    content: post.content,
    location: post.location || null,
    mediaUrls: post.mediaUrls || [],
    mediaOrientation: post.mediaOrientation || "landscape",
    thumbnail: post.thumbnail || null,
    duration: post.duration || 0,
    backgroundMusicUrl: post.backgroundMusicUrl || [],
    paths: parsedPaths,
    createdAt: post.createdAt,
    likesCount: post.likesCount || 0,
    commentsCount: post.commentsCount || 0,
    viewsCount: post.viewsCount || 0,
    sharesCount: post.sharesCount || 0,
    user: post.author
  };
};

export const getFeed = asyncHandler(async (req, res) => {
  const tStart = performance.now();
  const timeLog = {};
  const now = new Date();

  const userId = req.user.id;
  const hashtagQuery = req.query.hashtag || req.query.name;

  // =====================================================
  // 🔍 HASHTAG INTERCEPTOR (Strict Zero Fallback & Active/Expiry Guard)
  // =====================================================
  if (hashtagQuery) {
    const cleanTagName = hashtagQuery.replace(/^#/, "").trim().toLowerCase();

    const hashtag = await Hashtag.findOne({ where: { name: cleanTagName } });

    if (!hashtag) {
      return res.json({ success: true, feed: [], nextCursor: null });
    }

    const usages = await HashtagUsage.findAll({
      where: { hashtagId: hashtag.id },
      include: [
        {
          model: Post,
          as: "post",
          required: true,
          where: {
            status: "active",
            [Op.or]: [{ isSaved: true }, { expiresAt: { [Op.gt]: now } }]
          },
          include: [
            {
              model: User,
              as: "author",
              required: true,
              where: { isDeactivated: false },
              attributes: ["id", "name", "username", "profilePhoto", "isVerified"]
            }
          ]
        }
      ],
      order: [["post", "createdAt", "DESC"]]
    });

    const rawPosts = usages.map((u) => u.post).filter(Boolean);
    if (rawPosts.length === 0) {
      return res.json({ success: true, feed: [], nextCursor: null });
    }

    const formattedPosts = rawPosts.map(formatFeedPost);
    const feedWithLikes = await injectIsLikedFlag(formattedPosts, userId);

    timeLog.Hashtag_TOTAL = (performance.now() - tStart).toFixed(1) + "ms";
    console.log("📊 [PERF] GET /api/feed (HASHTAG):", timeLog);

    return res.json({
      success: true,
      feed: feedWithLikes,
      nextCursor: null
    });
  }

  // =====================================================
  // 🌍 NORMAL FEED LOGIC (Cursor & Ranking Based)
  // =====================================================
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 15));
  const isRefresh = req.query.refresh === "true";

  const cursor = req.query.cursor;
  const parsedCursor = cursor ? new Date(cursor) : null;
  const cursorDate = parsedCursor && !isNaN(parsedCursor.getTime()) ? parsedCursor : null;
  const timeCondition = cursorDate ? { createdAt: { [Op.lt]: cursorDate } } : {};

  // =====================================
  // 🚀 1. REDIS CACHE SYSTEM (Instant Delete & HLS Sync Safe)
  // =====================================
  const cacheKey = `user_feed:${userId}:c:${cursor || "start"}:l:${limit}`;

  const tRedisStart = performance.now();
  if (redisClient?.isReady && !isRefresh) {
    try {
      const cachedFeed = await redisClient.get(cacheKey);
      if (cachedFeed) {
        timeLog.Redis_HIT = (performance.now() - tRedisStart).toFixed(1) + "ms";
        const parsedFeed = JSON.parse(cachedFeed);
        const cachedItems = Array.isArray(parsedFeed.feed) ? parsedFeed.feed : [];

        // Fast PK validation (~1-2ms): strips deleted/expired posts instantly & refreshes HLS URLs/counts
        const cachedPostIds = cachedItems
          .filter((item) => item && !item.isAd && item.id)
          .map((item) => item.id);

        let validFeed = cachedItems;
        if (cachedPostIds.length > 0) {
          const livePosts = await Post.findAll({
            where: {
              id: { [Op.in]: cachedPostIds },
              status: "active",
              [Op.or]: [{ isSaved: true }, { expiresAt: { [Op.gt]: now } }]
            },
            attributes: ["id", "mediaUrls", "likesCount", "commentsCount", "viewsCount", "sharesCount"],
            raw: true
          });

          const liveMap = new Map(livePosts.map((p) => [String(p.id), p]));

          validFeed = cachedItems
            .filter((item) => {
              if (!item) return false;
              if (item.isAd) return true;
              return liveMap.has(String(item.id));
            })
            .map((item) => {
              if (item.isAd) return item;
              const live = liveMap.get(String(item.id));
              return {
                ...item,
                mediaUrls: live.mediaUrls || item.mediaUrls || [],
                likesCount: live.likesCount ?? item.likesCount ?? 0,
                commentsCount: live.commentsCount ?? item.commentsCount ?? 0,
                viewsCount: live.viewsCount ?? item.viewsCount ?? 0,
                sharesCount: live.sharesCount ?? item.sharesCount ?? 0
              };
            });
        }

        const feedWithLikes = await injectIsLikedFlag(validFeed, userId);
        timeLog.TOTAL_HIT = (performance.now() - tStart).toFixed(1) + "ms";
        console.log("📊 [PERF] GET /api/feed (CACHE HIT):", timeLog);

        return res.json({
          success: true,
          feed: feedWithLikes,
          nextCursor: parsedFeed.nextCursor
        });
      }
    } catch (cacheErr) {
      console.error("⚠️ Feed Redis Read Error:", cacheErr.message);
    }
  }
  timeLog.Redis_MISS = (performance.now() - tRedisStart).toFixed(1) + "ms";

  // =====================================
  // 🚫👥 2 & 3. PARALLEL: BLOCKED + FOLLOWING USERS
  // =====================================
  const tRelationsStart = performance.now();
  const [blockedUsers, following] = await Promise.all([
    Block.findAll({
      where: { [Op.or]: [{ blockerId: userId }, { blockedId: userId }] },
      attributes: ["blockerId", "blockedId"],
      raw: true
    }),
    Follower.findAll({
      where: { followerId: userId, status: "accepted" },
      attributes: ["followingId"],
      raw: true
    })
  ]);

  const blockedIds = blockedUsers.map((b) =>
    String(b.blockerId) === String(userId) ? b.blockedId : b.blockerId
  );
  const blockedSet = new Set(blockedIds.map(String));

  const followingIds = following.map((f) => f.followingId);
  followingIds.push(userId);
  const followingSet = new Set(followingIds.map(String));
  const safeFollowingIds = followingIds.filter((id) => !blockedSet.has(String(id)));
  const exploreExcludeIds = [...new Set([...followingIds, ...blockedIds])];
  timeLog.Relations = (performance.now() - tRelationsStart).toFixed(1) + "ms";

  // =====================================
  // 🔥🌍💰 4, 5, 6 & 9. PARALLEL: FOLLOWING + EXPLORE + TRENDING + ADS
  // =====================================
  const tPostsStart = performance.now();
  const activeExpiryCondition = {
    status: "active",
    [Op.or]: [{ isSaved: true }, { expiresAt: { [Op.gt]: now } }]
  };

  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const trendingTimeCondition = cursorDate
    ? { [Op.and]: [{ [Op.gte]: sevenDaysAgo }, { [Op.lt]: cursorDate }] }
    : { [Op.gte]: sevenDaysAgo };

  const trendingWhere = {
    ...activeExpiryCondition,
    createdAt: trendingTimeCondition,
    ...(blockedIds.length > 0 && { userId: { [Op.notIn]: blockedIds } })
  };

  const [followingPosts, explorePosts, trendingPosts, ads] = await Promise.all([
    Post.findAll({
      where: {
        ...timeCondition,
        ...activeExpiryCondition,
        userId: safeFollowingIds.length > 0 ? { [Op.in]: safeFollowingIds } : { [Op.eq]: userId }
      },
      include: [{
        model: User,
        as: "author",
        where: { isDeactivated: false },
        attributes: ["id", "name", "username", "profilePhoto", "isVerified"]
      }],
      order: [["createdAt", "DESC"]],
      limit
    }),
    Post.findAll({
      where: {
        ...timeCondition,
        ...activeExpiryCondition,
        userId: { [Op.notIn]: exploreExcludeIds }
      },
      include: [{
        model: User,
        as: "author",
        where: { isPrivate: false, isDeactivated: false },
        attributes: ["id", "name", "username", "profilePhoto", "isVerified"]
      }],
      order: [["createdAt", "DESC"]],
      limit
    }),
    Post.findAll({
      where: trendingWhere,
      include: [{
        model: User,
        as: "author",
        where: { isPrivate: false, isDeactivated: false },
        attributes: ["id", "name", "username", "profilePhoto", "isVerified"]
      }],
      order: [["likesCount", "DESC"], ["createdAt", "DESC"]],
      limit
    }),
    Ad.findAll({
      where: {
        status: "active",
        startDate: { [Op.lte]: now },
        endDate: { [Op.gte]: now }
      },
      order: [["priority", "DESC"]],
      limit: Math.ceil(limit / 5),
      raw: true
    })
  ]);
  timeLog.Posts_And_Ads_Parallel = (performance.now() - tPostsStart).toFixed(1) + "ms";

  // =====================================
  // 🧠 7. MERGE, DEDUPLICATE & FORMAT
  // =====================================
  const allPosts = [...followingPosts, ...explorePosts, ...trendingPosts];
  const uniquePosts = [];
  const seen = new Set();

  for (const post of allPosts) {
    if (post && post.id && !seen.has(post.id)) {
      seen.add(post.id);
      uniquePosts.push(post);
    }
  }

  let feed = uniquePosts
    .filter((post) => Boolean(post.author))
    .map(formatFeedPost);

  // =====================================
  // 🧠 8. FEED RANKING & SHUFFLE
  // =====================================
  feed = feed.map((item) => {
    let score = typeof calculateFeedScore === "function" ? calculateFeedScore(item) : 0;
    if (followingSet.has(String(item.user.id))) score += 20;
    if (item.user.isVerified) score += 10;
    if (isRefresh) score += Math.floor(Math.random() * 50);

    return { ...item, score };
  });

  feed.sort((a, b) => b.score - a.score || new Date(b.createdAt) - new Date(a.createdAt));
  const paginatedFeed = feed.slice(0, limit).map(({ score, ...rest }) => rest);

  // =====================================
  // 💰 9. ADS INJECTION ENGINE
  // =====================================
  const finalFeed = [];
  let adIndex = 0;
  for (let i = 0; i < paginatedFeed.length; i++) {
    finalFeed.push(paginatedFeed[i]);
    if ((i + 1) % 5 === 0 && ads[adIndex]) {
      finalFeed.push({
        type: "ad",
        id: ads[adIndex].id,
        title: ads[adIndex].title,
        imageUrl: ads[adIndex].imageUrl,
        redirectUrl: ads[adIndex].redirectUrl,
        isAd: true
      });
      adIndex++;
    }
  }

  // =====================================
  // 🚀 10. GENERATE NEXT CURSOR & CACHE
  // =====================================
  let nextCursor = null;
  if (finalFeed.length > 0) {
    const lastPost = [...finalFeed].reverse().find((item) => !item.isAd);
    if (lastPost) {
      nextCursor = lastPost.createdAt;
    }
  }

  const cacheData = { feed: finalFeed, nextCursor };

  if (redisClient?.isReady && finalFeed.length > 0) {
    redisClient.setEx(cacheKey, 180, JSON.stringify(cacheData)).catch(() => {});
  }

  const tLikesStart = performance.now();
  const feedWithLikes = await injectIsLikedFlag(finalFeed, userId);
  timeLog.Inject_Likes = (performance.now() - tLikesStart).toFixed(1) + "ms";
  timeLog.TOTAL_MISS = (performance.now() - tStart).toFixed(1) + "ms";

  console.log("📊 [PERF] GET /api/feed (CACHE MISS):", timeLog);

  return res.json({
    success: true,
    feed: feedWithLikes,
    nextCursor
  });
});