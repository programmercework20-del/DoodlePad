import { Post, User, Comment, PostLike } from '../models/index.js';
import { Op } from 'sequelize';



// Get all posts with filters
export const getFeedPosts = async (req, res) => {
  try {
    // ✅ Admin Panel hamesha ?search=&type=&status=&page=1 bhejta hai
    const isAdminPanelRequest =
      "status" in req.query || "search" in req.query;

    /* =====================================================
       1. ADMIN PANEL FLOW (Saari 429 posts + Filters)
    ===================================================== */
    if (isAdminPanelRequest) {
      const {
        page = 1,
        limit = 20,
        search = "",
        type = "",
        status = ""
      } = req.query;

      const parsedPage = parseInt(page, 10) || 1;
      const parsedLimit = parseInt(limit, 10) || 20;
      const offset = (parsedPage - 1) * parsedLimit;

      const whereClause = {};

      if (type && type.toLowerCase() !== "all") {
        whereClause.type = type;
      }

      if (status && status.toLowerCase() !== "all") {
        whereClause.status = status;
      }

      if (search && search.trim() !== "") {
        whereClause.caption = { [Op.iLike]: `%${search.trim()}%` }; // MySQL ho toh Op.like kar dein
      }

      const { count, rows: posts } = await Post.findAndCountAll({
        where: whereClause,
        limit: parsedLimit,
        offset,
        distinct: true,
        order: [["createdAt", "DESC"]],
        include: [
          {
            model: User,
            as: "author",
            attributes: ["id", "name", "username", "profilePhoto"],
            required: false
          }
        ]
      });

      return res.json({
        success: true,
        data: {
          posts,
          pagination: {
            total: count,
            page: parsedPage,
            limit: parsedLimit,
            totalPages: Math.ceil(count / parsedLimit)
          }
        }
      });
    }

    /* =====================================================
       2. LIVE MOBILE APP FEED FLOW (100% Original Logic)
    ===================================================== */
    const userId = req.user.id;
    const { page = 1, limit = 10 } = req.query;
    const offset = (page - 1) * limit;

    const posts = await Post.findAll({
      where: {
        status: "active",
        [Op.or]: [
          { isSaved: true },
          { expiresAt: { [Op.gt]: new Date() } }
        ]
      },
      limit: parseInt(limit, 10),
      offset: parseInt(offset, 10),
      order: [["createdAt", "DESC"]],
      include: [
        {
          model: User,
          as: "author",
          attributes: ["id", "name", "username", "profilePhoto"]
        },
        {
          model: Comment,
          as: "comments",
          limit: 2,
          order: [["createdAt", "DESC"]],
          include: [
            {
              model: User,
              as: "user",
              attributes: ["id", "name", "username"]
            }
          ]
        }
      ]
    });

    const formattedPosts = await Promise.all(
      posts.map(async (post) => {
        const isLiked = await PostLike.findOne({
          where: { postId: post.id, userId }
        });

        return {
          id: post.id,
          type: post.type,
          caption: post.caption,
          mediaUrls: post.mediaUrls || [post.mediaUrl],
          createdAt: post.createdAt,
          author: post.author,
          stats: {
            likes: post.likesCount,
            comments: post.commentsCount,
            shares: post.sharesCount
          },
          isLiked: !!isLiked,
          previewComments: post.comments,
          backgroundMusicUrl: post.backgroundMusicUrl || []
        };
      })
    );

    return res.json({
      success: true,
      data: formattedPosts
    });
  } catch (error) {
    console.error("Feed/Posts error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch posts"
    });
  }
};
export const getPostById = async (req, res) => {
  try {
    const { id } = req.params;
    const post = await Post.findByPk(id, {
      include: [
        { model: User, as: "author", attributes: ["id", "name", "username", "profilePhoto", "status"] },
        {
          model: Comment,
          as: "comments",
          limit: 10,
          order: [["createdAt", "DESC"]],
          include: [{ model: User, as: "user", attributes: ["id", "name", "username"] }]
        }
      ]
    });
    if (!post) return res.status(404).json({ success: false, message: "Post not found" });
    res.json({ success: true, data: post });
  } catch (error) {
    console.error("Get post by ID error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

export const hidePost = async (req, res) => {
  try {
    const { id } = req.params;
    const post = await Post.findByPk(id);
    if (!post) return res.status(404).json({ success: false, message: "Post not found" });
    post.status = "hidden";
    await post.save();
    res.json({ success: true, message: "Post hidden successfully" });
  } catch (error) {
    console.error("Hide post error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

export const deletePost = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id; // 🔥 protect middleware se logged-in user ki ID milegi

    // 1. Database se post fetch karo
    const post = await Post.findByPk(id);
    
    if (!post) {
      return res.status(404).json({ success: false, message: "Post not found" });
    }

    // 2. 🛡️ SECURITY CHECK: Ownership Validation
    // Agar post ka userId req.user.id se match nahi karta (aur user admin bhi nahi hai), toh block karo
    if (post.userId !== userId && req.user.role !== "admin") {
      return res.status(403).json({ 
        success: false, 
        message: "Access denied. You can only delete your own posts." 
      });
    }

    // 3. Soft Delete Execution
    post.status = "deleted";
    await post.save();

    // 4. 🧹 REDIS CACHE CLEARING
    if (typeof redisClient !== 'undefined' && redisClient?.isReady) {
      try {
        await redisClient.del(`userPosts:${post.userId}`);
        await redisClient.del(`post:${id}`);
        console.log(`🧹 Cache wiped out for userPosts:${post.userId}`);
      } catch (cacheErr) {
        console.error("⚠️ Redis Cache clearance exception:", cacheErr.message);
      }
    }

    return res.json({ success: true, message: "Post deleted successfully" });
  } catch (error) {
    console.error("🔥 DELETE POST ERROR:", error);
    return res.status(500).json({ success: false, message: "Server error during deletion" });
  }
};

export const markSensitive = async (req, res) => {
  try {
    const { id } = req.params;
    const post = await Post.findByPk(id);
    if (!post) return res.status(404).json({ success: false, message: "Post not found" });
    post.status = "sensitive";
    await post.save();
    res.json({ success: true, message: "Post marked as sensitive" });
  } catch (error) {
    console.error("Mark sensitive error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

export const disableComments = async (req, res) => {
  try {
    const { id } = req.params;
    const { disabled } = req.body;
    const post = await Post.findByPk(id);
    if (!post) return res.status(404).json({ success: false, message: "Post not found" });
    post.commentsEnabled = !disabled;
    await post.save();
    res.json({ success: true, message: disabled ? "Comments disabled" : "Comments enabled" });
  } catch (error) {
    console.error("Disable comments error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};
