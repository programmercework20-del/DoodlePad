import Comment from "../../models/Comment.js";
import Notification from "../../models/Notification.js";
import Post from "../../models/Post.js";
import User from "../../models/User.js";
import CommentLike from "../../models/CommentLike.js";
import { createNotification } from "../../services/notification.service.js";
import redisClient from "../../config/redis.js";
import { bucket } from "../../config/firebase.js"; 
import { getIO } from "../../socket/socket.js";
import { injectCommentIsLikedFlag } from "../../utils/commentHelpers.js";
import { getMediaUrl, CACHE_CONTROL_IMMUTABLE } from "../../services/gcsService.js";

export const addComment = async (req, res) => {
  try {
    const userId = req.user.id;
    const { postId } = req.params;
    // 🔥 FE se metadata variables extract kiye
    const { type, content, parentId, mediaWidth, mediaHeight, audioDuration } = req.body;

    let mediaUrl = null;

    if (req.file) {
      const fileName = `comments/comment_${userId}_${Date.now()}`;
      const blob = bucket.file(fileName);
      await blob.save(req.file.buffer, { 
        metadata: {
          contentType: req.file.mimetype,
          cacheControl: CACHE_CONTROL_IMMUTABLE,
        },
        resumable: false 
      });
      mediaUrl = getMediaUrl(fileName);
    }

    const post = await Post.findByPk(postId);
    if (!post) return res.status(404).json({ success: false, message: "Post not found" });

    const comment = await Comment.create({
      postId,
      userId,
      type: type || "text",
      content,
      mediaUrl,
      parentId: parentId || null,
      mediaWidth: mediaWidth ? parseInt(mediaWidth) : null,
      mediaHeight: mediaHeight ? parseInt(mediaHeight) : null,
      audioDuration: audioDuration ? parseFloat(audioDuration) : null
    });

    await post.increment("commentsCount");

    // 🚀 PRODUCTION REDIS MANAGEMENT
    if (redisClient?.isReady) {
      await redisClient.del(`comments:${postId}`);
      await redisClient.del(`post:${postId}`);
      await redisClient.del(`userPosts:${post.userId}`);
      console.log(`🧹 Cache cleared for postId: ${postId}`);

      // 🗑️ Clear ALL pagination cache for this post when a comment is added
      try {
        const keys = await redisClient.keys(`comments:${postId}:*`);
        if (keys.length > 0) {
          await redisClient.del(keys);
        }
      } catch (err) {
        console.error("Redis cache clear error:", err);
      }
    }

    // 🔔 NOTIFICATION LOGIC
    let receiverId = post.userId; 
    let notificationType = "COMMENT_POST";

    if (parentId) {
      const parentComment = await Comment.findByPk(parentId);
      if (parentComment) {
        receiverId = parentComment.userId;
        notificationType = "REPLY_COMMENT"; 
      }
    }

    // 🎨 PRO-LEVEL UX FIX: Parse content for Push Notifications so raw JSON isn't sent
    let notificationBody = content || "Sent a comment";
    if (type === "doodle") {
        notificationBody = "🎨 Sent you a doodle";
    } else if (type === "image") {
        notificationBody = "📷 Sent an image";
    } else if (type === "video") {
        notificationBody = "🎥 Sent a video";
    } else if (type === "audio") {
        notificationBody = "🎵 Sent a voice note";
    }

    if (receiverId !== userId) {
      // NOTE: Ensure your createNotification helper is passing this 'notificationBody' 
      // instead of 'content' to FCM if that's where the push payload is built!
      createNotification({
        senderId: userId,
        receiverId,
        type: notificationType,
        postId,
        commentId: comment.id,
        message: notificationBody // Passed down so FCM uses this clean string
      }).catch(e => console.error("Notification delivery failed:", e));
    }

    // 🔥 FORMAT THE NEW COMMENT FOR FRONTEND & SOCKET
    const formattedNewComment = {
      ...comment.get({ plain: true }),
      isLiked: false, 
      user: {
        id: req.user.id,
        username: req.user.username,
        profilePhoto: req.user.profilePhoto
      },
      replies: [],
      repliesCount: 0 // New comment pe 0 replies
    };

    // 📡 6. REAL-TIME SOCKET BROADCAST
    try {
      const io = getIO();
      if (io) {
        io.to(postId).emit("new_comment", formattedNewComment);
      }
    } catch (socketErr) {
      console.log("⚠️ Socket broadcast failed");
    }

    return res.status(201).json({
      success: true,
      message: parentId ? "Reply added" : "Comment added",
      comment: formattedNewComment 
    });

  } catch (error) {
    console.error("🔥 ADD COMMENT ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to add comment" });
  }
};

export const getPostComments = async (req, res) => {
  try {
    const { postId } = req.params;
    const currentUserId = req.user?.id; 
    
    // 1. 🛡️ STRICT PAGINATION VALIDATION (As requested by FE)
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 15)); // Max cap 50
    const offset = (page - 1) * limit;

    // 2. ⚡ REDIS CACHE KEY (Including pagination params)
    const cacheKey = `comments:${postId}:page:${page}:limit:${limit}`;

    let rawResponse = null;

    if (redisClient?.isReady) {
      const cached = await redisClient.get(cacheKey);
      if (cached) rawResponse = JSON.parse(cached);
    }

    if (!rawResponse) {
      // 3. 📊 AUTHORITATIVE TOTAL COUNT
      const totalComments = await Comment.count({
        where: { postId, parentId: null, status: "active" }
      });

      // 4. 🗄️ FETCH TARGET PAGE (With deterministic ordering)
      const topLevelComments = await Comment.findAll({
        where: { postId, parentId: null, status: "active" },
        include: [{ model: User, as: "user", attributes: ["id", "username", "profilePhoto"] }],
        order: [["createdAt", "DESC"], ["id", "DESC"]], // Ensures stable sorting across pages
        limit: limit,
        offset: offset
      });

      // 5. 💬 NESTED REPLIES (Max 2 per top-level comment)
      const commentsWithReplies = await Promise.all(topLevelComments.map(async (c) => {
        const commentJSON = c.get({ plain: true });
        
        const repliesCount = await Comment.count({ where: { parentId: c.id, status: "active" } });
        
        const replies = await Comment.findAll({
          where: { parentId: c.id, status: "active" },
          include: [{ model: User, as: "user", attributes: ["id", "username", "profilePhoto"] }],
          order: [["createdAt", "ASC"]], 
          limit: 2
        });

        commentJSON.repliesCount = repliesCount;
        commentJSON.replies = replies.map(r => r.get({ plain: true }));
        return commentJSON;
      }));

      // Calculate hasMore precisely
      const hasMore = (offset + commentsWithReplies.length) < totalComments;

      rawResponse = {
        totalComments,
        page,
        limit,
        hasMore,
        comments: commentsWithReplies
      };

      // Cache the structure BEFORE injecting user-specific 'isLiked' flags
      if (redisClient?.isReady) {
        await redisClient.setEx(cacheKey, 120, JSON.stringify(rawResponse));
      }
    }

    // 6. 👤 INJECT DYNAMIC USER FLAGS (Runs outside cache)
    const finalizedComments = await injectCommentIsLikedFlag(rawResponse.comments, currentUserId);

    // 7. 🚀 FINAL FE-COMPLIANT CONTRACT RESPONSE
    return res.json({
      success: true,
      totalComments: rawResponse.totalComments,
      page: rawResponse.page,
      limit: rawResponse.limit,
      hasMore: rawResponse.hasMore,
      comments: finalizedComments
    });

  } catch (error) {
    console.error("🔥 GET COMMENTS ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch comments" });
  }
};

// 🔥 NEW PREMIUM FUNCTION: Baki bache hue replies mangwane ke liye
export const getCommentReplies = async (req, res) => {
  try {
    const { commentId } = req.params;
    const { page = 1, limit = 10 } = req.query;
    const currentUserId = req.user?.id;
    const offset = (page - 1) * limit;

    const replies = await Comment.findAll({
      where: { parentId: commentId, status: "active" },
      include: [{ model: User, as: "user", attributes: ["id", "username", "profilePhoto"] }],
      order: [["createdAt", "ASC"]],
      limit: parseInt(limit),
      offset: parseInt(offset)
    });

    const rawReplies = replies.map(r => r.get({ plain: true }));
    const finalizedReplies = await injectCommentIsLikedFlag(rawReplies, currentUserId);

    return res.json({ success: true, replies: finalizedReplies });

  } catch (error) {
    console.error("🔥 GET REPLIES ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch replies" });
  }
};

export const deleteOwnComment = async (req, res) => {
  try {
    const userId = req.user.id;
    const { postId, commentId } = req.params;

    // 1. Find comment
    const comment = await Comment.findByPk(commentId);
    
    if (!comment) {
      return res.status(404).json({ success: false, message: "Comment not found" });
    }

    // 2. Check Authorization (Owner OR Admin)
    const isOwner = comment.userId === userId;
    const isAdmin = Boolean(req.user.isAdmin) || req.user.role === 'admin';

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ 
        success: false, 
        message: "You are not authorized to delete this comment" 
      });
    }

    const targetPostId = postId || comment.postId; 

    // 🔥 FIX: OPTION 1 - CLEAN UP ORPHANED FOREIGN KEYS BEFORE DELETING
    // Ye line database ko crash hone se bachayegi (Foreign Key Constraint Fix)
    if (Notification) await Notification.destroy({ where: { commentId } }).catch(() => {});
    if (CommentLike) await CommentLike.destroy({ where: { commentId } }).catch(() => {});
    
    // Optional: Agar is comment ke replies hain, toh unhe soft-delete/unlink kar do
    await Comment.update({ parentId: null }, { where: { parentId: commentId } }).catch(() => {});

    // 3. Delete main comment
    await comment.destroy();

    // 4. Decrement post comments count
    if (targetPostId) {
      await Post.decrement('commentsCount', { 
        by: 1, 
        where: { id: targetPostId } 
      });
    }

    // 5. Clear Redis Cache
    // 🚀 PRODUCTION REDIS MANAGEMENT
    if (redisClient?.isReady) {
      await redisClient.del(`comments:${targetPostId}`);
      await redisClient.del(`post:${targetPostId}`);
      await redisClient.del(`userPosts:${comment.userId}`);
      console.log(`🧹 Cache cleared for postId: ${targetPostId}`);

      // 🗑️ Clear ALL pagination cache for this post when a comment is deleted
      try {
        const keys = await redisClient.keys(`comments:${targetPostId}:*`);
        if (keys.length > 0) {
          await redisClient.del(keys);
        }
      } catch (err) {
        console.error("Redis cache clear error:", err);
      }
    }

    // 6. Success Response
    return res.status(200).json({ 
      success: true, 
      message: "Comment deleted successfully",
      commentId 
    });
  } catch (error) {
    console.error("🔥 Delete comment error:", error);
    return res.status(500).json({ 
      success: false, 
      message: error.message || "Delete failed" 
    });
  }
};

export const likeComment = async (req, res) => {
  try {
    const userId = req.user.id;
    const { commentId } = req.params;

    const comment = await Comment.findByPk(commentId, { 
      attributes: ['id', 'userId', 'postId', 'likesCount'] 
    });
    
    if (!comment) return res.status(404).json({ success: false, message: "Comment not found" });

    const existing = await CommentLike.findOne({ where: { commentId, userId } });

    let action;
    let newLikesCount;

    if (existing) {
      await existing.destroy();
      newLikesCount = Math.max(0, comment.likesCount - 1);
      await Comment.update({ likesCount: newLikesCount }, { where: { id: commentId } });
      action = "unliked";
    } else {
      await CommentLike.create({ commentId, userId });
      newLikesCount = comment.likesCount + 1;
      await Comment.update({ likesCount: newLikesCount }, { where: { id: commentId } });
      action = "liked";
    }

    res.json({ success: true, action, likesCount: newLikesCount });

    try {
      const io = getIO();
      if (io) {
        io.to(comment.postId).emit("comment_like_updated", {
          commentId, postId: comment.postId, likesCount: newLikesCount, action, userId
        });
      }
    } catch (socketErr) {
      console.error("⚠️ Socket emit failed:", socketErr.message);
    }

    if (action === "liked" && comment.userId !== userId) {
      createNotification({
        senderId: userId, receiverId: comment.userId, type: "LIKE_COMMENT", postId: comment.postId, commentId
      }).catch(e => console.error("⚠️ Notification Error:", e));
    }

    if (redisClient?.isReady) {
      redisClient.del(`comments:${comment.postId}`)
        .then(() => console.log(`🧹 Cache cleared for comments:${comment.postId}`))
        .catch(e => console.error("Redis clear error:", e));
    }

  } catch (error) {
    console.error("🔥 LIKE COMMENT ERROR:", error);
    if (!res.headersSent) {
      return res.status(500).json({ success: false, message: "Like failed" });
    }
  }
};