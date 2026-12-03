import { Op, literal } from "sequelize";
import Post from "../../models/Post.js";
import User from "../../models/User.js";
import Hashtag from "../../models/Hashtag.js";
import HashtagUsage from "../../models/HashtagUsage.js";
import Block from "../../models/Block.js";
import { injectIsLikedFlag } from "../../utils/postHelpers.js";
import Follower from "../../models/Follower.js";

export const getExploreFeed = async (req, res) => {
  try {
    // Prevent stale/cached Explore responses after post deletion
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");

    const userId = req.user?.id;

    // Pagination Logic
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 15;
    const offset = (page - 1) * limit;

    // ========================================
    // SAFE BLOCKED, SELF & FOLLOWINGS EXCLUSION
    // ========================================
    let excludeUserIds = [];

    if (userId) {
      const blocked = await Block.findAll({
        where: {
          [Op.or]: [{ blockerId: userId }, { blockedId: userId }]
        }
      });
      const blockedIdsArray = blocked.map(b => b.blockerId === userId ? b.blockedId : b.blockerId);

      const myFollowing = await Follower.findAll({
        where: { followerId: userId, status: "accepted" },
        attributes: ["followingId"],
        raw: true
      });
      const followingIdsArray = myFollowing.map(f => f.followingId);

      excludeUserIds = [...blockedIdsArray, ...followingIdsArray, userId];
    }

    const userExclusionCondition = excludeUserIds.length > 0 ? { [Op.notIn]: excludeUserIds } : undefined;

    // ========================================
    // TRENDING POSTS (The Main Infinite Grid)
    // ========================================
    const trendingPosts = await Post.findAll({
      where: {
        status: "active",
        ...(userExclusionCondition && { userId: userExclusionCondition }),
        [Op.or]: [
          { isSaved: true },
          { expiresAt: { [Op.gt]: new Date() } }
        ]
      },
      include: [{
        model: User,
        as: "author",
        attributes: ["id", "name", "profilePhoto", "isVerified"],
        where: { isPrivate: false, isDeactivated: false },
        required: true
      }],
      attributes: {
        include: [
          [
            literal(`(("Post"."likesCount" * 4) + ("Post"."commentsCount" * 6) + ("Post"."sharesCount" * 8))`),
            "score"
          ]
        ]
      },
      order: [[literal(`score`), "DESC"], ["createdAt", "DESC"]],
      limit: limit,
      offset: offset
    });

    if (page === 1 && trendingPosts.length > 0) {
      const engagedPosts = trendingPosts.filter(p => p.dataValues.score > 0);
      const zeroScorePosts = trendingPosts.filter(p => p.dataValues.score == 0);

      for (let i = zeroScorePosts.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [zeroScorePosts[i], zeroScorePosts[j]] = [zeroScorePosts[j], zeroScorePosts[i]];
      }

      trendingPosts.length = 0;
      trendingPosts.push(...engagedPosts, ...zeroScorePosts);
    }

    // ========================================
    // PAGE 1 EXCLUSIVE DATA (Database Saver)
    // ========================================
    let recentPosts = [];
    let trendingHashtagPosts = [];
    let suggestedCreators = [];

    if (page === 1) {
      recentPosts = await Post.findAll({
        where: {
          status: "active",
          ...(userExclusionCondition && { userId: userExclusionCondition })
        },
        include: [{
          model: User,
          as: "author",
          attributes: ["id", "name", "profilePhoto", "isVerified"],
          where: { isPrivate: false, isDeactivated: false },
          required: true
        }],
        order: [["createdAt", "DESC"]],
        limit: 10
      });

      const hashtags = await Hashtag.findAll({ order: [["postsCount", "DESC"]], limit: 5 });

      for (const hashtag of hashtags) {
        const usages = await HashtagUsage.findAll({
          where: { hashtagId: hashtag.id },
          include: [{
            model: Post,
            as: "post",
            where: {
              status: "active",
              ...(userExclusionCondition && { userId: userExclusionCondition })
            },
            required: true,
            include: [{
              model: User,
              as: "author",
              attributes: ["id", "name", "profilePhoto", "isVerified"],
              where: { isPrivate: false, isDeactivated: false },
              required: true
            }]
          }],
          limit: 6
        });

        const activeHashtagPosts = usages
          .filter(u => u.post && u.post.status === "active")
          .map(u => u.post);

        trendingHashtagPosts.push({
          hashtag: hashtag.name,
          postsCount: hashtag.postsCount,
          posts: activeHashtagPosts
        });
      }

      suggestedCreators = await User.findAll({
        where: {
          isDeactivated: false,
          ...(userExclusionCondition && { id: userExclusionCondition }),
          isPrivate: false
        },
        attributes: ["id", "name", "profilePhoto", "isVerified"],
        order: [["isVerified", "DESC"], ["createdAt", "DESC"]],
        limit: 10
      });
    }

    // ========================================
    // FORMAT & INJECT IS_LIKED
    // ========================================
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

    const formattedTrendingPosts = await injectIsLikedFlag(trendingPosts.map(formatPost), userId);
    const formattedRecentPosts = await injectIsLikedFlag(recentPosts.map(formatPost), userId);

    const formattedTrendingHashtagPosts = page === 1 ? await Promise.all(
      trendingHashtagPosts.map(async (group) => ({
        ...group,
        posts: await injectIsLikedFlag(group.posts.map(formatPost), userId)
      }))
    ) : [];

    const hasMore = trendingPosts.length === limit;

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
        hasMore: hasMore
      }
    });

  } catch (error) {
    console.error("EXPLORE ERROR:", error);
    res.status(500).json({ success: false, message: "Failed to load explore" });
  }
};