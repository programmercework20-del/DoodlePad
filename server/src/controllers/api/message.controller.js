import { Message, Conversation, ConversationParticipant, Follower, User, Post } from "../../models/index.js";
// import { getIO, getOnlineUsers } from "../../socket/socket.js";
import { getIO, isUserOnline, joinUserSocketsToRoom } from "../../socket/socket.js";
import { createNotification } from "../../services/notification.service.js";
import { Op } from "sequelize";
import redisClient from "../../config/redis.js";
import sequelize from "../../config/db.js";
import { bucket } from "../../config/firebase.js";
import ffmpeg from "fluent-ffmpeg";
import fs from "fs";
import path from "path";
import os from "os";
import sharp from "sharp";
import Block from "../../models/Block.js";
import { getMediaUrl, CACHE_CONTROL_IMMUTABLE } from "../../services/gcsService.js";

// 🔥 Doodle image rasterization
import { generateDoodleImage } from "../../utils/doodleRenderer.js"; 

const validateUUID = (uuid) => {
  if (!uuid || typeof uuid !== "string") return false;
  const re = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return re.test(uuid.trim());
};

const cleanUuidInput = (rawVal) => {
  if (!rawVal) return null;
  if (typeof rawVal === "object" && rawVal.id) {
    return cleanUuidInput(rawVal.id);
  }
  const str = String(rawVal).trim();
  if (!str || str === "null" || str === "undefined" || str === "[object Object]") return null;
  return validateUUID(str) ? str : null;
};

const extractClientMessageId = (body = {}) => {
  const raw =
    body.clientMessageId ??
    body.tempId ??
    body.localId ??
    body.optimisticId ??
    body.clientTempId ??
    null;
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str || str === "null" || str === "undefined" || str === "[object Object]") return null;
  return str;
};

const clearConversationCache = async (senderId, receiverId) => {
  if (!redisClient?.isReady) return;
  try {
    const keys = [
      `conversations:${senderId}`,
      `conversations:${receiverId}`,
      `conversations:v2:${senderId}`,
      `conversations:v2:${receiverId}`
    ];
    await Promise.all(keys.map(k => redisClient.del(k)));
  } catch (e) {
    console.error("❌ Redis Cache clear error:", e.message);
  }
};

const findSharedConversation = async (userA, userB, transaction = null) => {
  if (!validateUUID(userA) || !validateUUID(userB)) return null;

  const userAConvs = await ConversationParticipant.findAll({
    where: { userId: userA },
    attributes: ["conversationId"],
    transaction
  });

  const convIds = userAConvs.map((c) => c.conversationId);
  if (convIds.length === 0) return null;

  const match = await ConversationParticipant.findOne({
    where: {
      conversationId: { [Op.in]: convIds },
      userId: userB
    },
    transaction
  });

  if (!match) return null;
  return Conversation.findByPk(match.conversationId, { transaction });
};

const resolveConversationFromParam = async (rawParamId, currentUserId, transaction = null) => {
  const paramId = cleanUuidInput(rawParamId);
  if (!paramId) {
    return { isValidFormat: false, conversation: null, isParticipant: false, peerUserId: null };
  }

  const existingConv = await Conversation.findByPk(paramId, { transaction });
  if (existingConv) {
    let isParticipant = true;
    let peerUserId = null;

    if (currentUserId) {
      const participants = await ConversationParticipant.findAll({
        where: { conversationId: existingConv.id },
        transaction
      });
      isParticipant = participants.some(p => p.userId === currentUserId);
      const other = participants.find(p => p.userId !== currentUserId);
      peerUserId = other ? other.userId : null;
    }

    return {
      isValidFormat: true,
      conversation: existingConv,
      isParticipant,
      peerUserId
    };
  }

  if (currentUserId) {
    const sharedConv = await findSharedConversation(currentUserId, paramId, transaction);
    if (sharedConv) {
      return {
        isValidFormat: true,
        conversation: sharedConv,
        isParticipant: true,
        peerUserId: paramId
      };
    }

    const targetUser = await User.findByPk(paramId, { attributes: ["id"], transaction });
    if (targetUser) {
      return {
        isValidFormat: true,
        conversation: null,
        isParticipant: true,
        peerUserId: paramId
      };
    }
  }

  return { isValidFormat: true, conversation: null, isParticipant: false, peerUserId: null };
};

const resolveChatTargets = async ({ senderId, body = {}, params = {}, query = {}, cleanReplyToId, transaction = null }) => {
  let receiverId =
    cleanUuidInput(body.receiverId) ||
    cleanUuidInput(body.recipientId) ||
    cleanUuidInput(body.toUserId) ||
    cleanUuidInput(body.targetUserId) ||
    cleanUuidInput(body.peerId) ||
    cleanUuidInput(body.userId) ||
    cleanUuidInput(body.user) ||
    cleanUuidInput(params.receiverId) ||
    cleanUuidInput(query.receiverId) ||
    null;

  let conversationId =
    cleanUuidInput(body.conversationId) ||
    cleanUuidInput(body.chatId) ||
    cleanUuidInput(body.roomId) ||
    cleanUuidInput(params.conversationId) ||
    cleanUuidInput(query.conversationId) ||
    null;

  if (receiverId && receiverId === senderId) {
    receiverId = null;
  }

  if (cleanReplyToId && (!receiverId || !conversationId)) {
    const repliedMsg = await Message.findByPk(cleanReplyToId, { transaction });
    if (repliedMsg) {
      if (!conversationId) conversationId = repliedMsg.conversationId;
      if (!receiverId) receiverId = repliedMsg.senderId === senderId ? repliedMsg.receiverId : repliedMsg.senderId;
    }
  }

  let realConv = conversationId ? await Conversation.findByPk(conversationId, { transaction }) : null;

  if (realConv) {
    if (!receiverId) {
      const otherParticipant = await ConversationParticipant.findOne({
        where: { conversationId: realConv.id, userId: { [Op.ne]: senderId } },
        transaction
      });
      receiverId = otherParticipant ? otherParticipant.userId : null;
    }
  } else {
    let peerId = receiverId;
    if (!peerId && conversationId && conversationId !== senderId) {
      const userCheck = await User.findByPk(conversationId, { attributes: ["id"], transaction });
      if (userCheck) {
        peerId = conversationId;
      }
    }

    if (peerId && peerId !== senderId) {
      receiverId = peerId;
      let sharedConv = await findSharedConversation(senderId, receiverId, transaction);
      if (!sharedConv) {
        const follow = await Follower.findOne({
          where: { followerId: receiverId, followingId: senderId, status: "accepted" },
          transaction
        });
        sharedConv = await Conversation.create({ isRequest: !follow }, { transaction });
        await ConversationParticipant.bulkCreate([
          { conversationId: sharedConv.id, userId: senderId },
          { conversationId: sharedConv.id, userId: receiverId }
        ], { transaction });
      }
      conversationId = sharedConv.id;
    } else {
      conversationId = null;
      receiverId = null;
    }
  }

  return {
    receiverId: validateUUID(receiverId) ? receiverId : null,
    conversationId: validateUUID(conversationId) ? conversationId : null
  };
};

const getReplyIncludeConfig = () => ({
  model: Message,
  as: "replyTo",
  attributes: [
    "id",
    "conversationId",
    "senderId",
    "receiverId",
    "content",
    "mediaUrl",
    "thumbnail",
    "duration",
    "type",
    "postId",
    "cardSlides",
    "status",
    "createdAt"
  ],
  required: false,
  include: [
    {
      model: User,
      as: "sender",
      attributes: ["id", "username", "name", "profilePhoto"],
      required: false
    },
    {
      model: Post,
      as: "post",
      attributes: ["id", "mediaUrls", "caption", "thumbnail", "type"],
      required: false,
      include: [
        {
          model: User,
          as: "author",
          attributes: ["id", "username", "profilePhoto"],
          required: false
        }
      ]
    }
  ]
});

const sanitizeReplyObject = (replyMsg) => {
  if (!replyMsg) return null;
  const plain = typeof replyMsg.get === "function" ? replyMsg.get({ plain: true }) : { ...replyMsg };

  if (plain.status === "deleted") {
    return {
      id: plain.id,
      conversationId: plain.conversationId,
      senderId: plain.senderId,
      receiverId: plain.receiverId,
      sender: plain.sender || null,
      type: plain.type,
      content: "This message was deleted",
      mediaUrl: null,
      thumbnail: null,
      duration: null,
      postId: null,
      post: null,
      cardSlides: null,
      status: "deleted",
      isDeleted: true,
      createdAt: plain.createdAt
    };
  }

  return plain;
};

const formatMessagePayload = (msgInstanceOrPlain) => {
  const plain = typeof msgInstanceOrPlain.get === "function"
    ? msgInstanceOrPlain.get({ plain: true })
    : { ...msgInstanceOrPlain };

  plain.replyToId = plain.replyToId || null;
  plain.replyTo = plain.replyTo ? sanitizeReplyObject(plain.replyTo) : null;
  return plain;
};


// ============================================================
// 🔥 SEND MESSAGE (Supports Direct JSON & Legacy Multipart)
// ============================================================
export const sendMessage = async (req, res) => {
  const transaction = await sequelize.transaction();

  try {
    const senderId = req.user.id;
    const { content, type = "text", postId, replyToId } = req.body;
    const cleanReplyToId = cleanUuidInput(replyToId || req.body?.replyTo?.id);
    const clientMessageId = extractClientMessageId(req.body);

    console.log("📨 [sendMessage] Incoming body:", JSON.stringify(req.body));

    const { receiverId, conversationId } = await resolveChatTargets({
      senderId,
      body: req.body,
      params: req.params,
      query: req.query,
      cleanReplyToId,
      transaction
    });

    if (!receiverId) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: "Valid receiverId is required" });
    }

    if ((req.body.replyToId || req.body?.replyTo?.id) && !cleanReplyToId) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: "Invalid replyToId format" });
    }

    // Require content OR a file OR a direct media URL OR a shared post
    if (!content && !req.file && !req.body.mediaUrl && !req.body.uploadedFileName && type !== "shared_post") {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: "Message content or media is required" });
    }

    const blockCheck = await Block.findOne({
      where: {
        [Op.or]: [
          { blockerId: senderId, blockedId: receiverId },
          { blockerId: receiverId, blockedId: senderId }
        ]
      },
      transaction
    });

    if (blockCheck) {
      await transaction.rollback();
      return res.status(403).json({ success: false, message: "Message cannot be sent due to block status." });
    }

    let mediaUrl = null;
    let thumbnail = null;
    let finalType = type;
    let duration = null;

    // 🔥 2. FILE UPLOAD & MEDIA LOGIC (UPGRADED FOR JSON MIGRATION)
    // Route A: Direct JSON Upload (Fast)
    if (req.body.mediaUrl || req.body.uploadedFileName) {
      const rawUrl = req.body.mediaUrl || req.body.uploadedFileName;
      mediaUrl = rawUrl.startsWith('http') ? rawUrl : getMediaUrl(rawUrl);
      finalType = type; // FE determines type
      duration = req.body.duration ? parseFloat(req.body.duration) : null;
      
      if (req.body.thumbnailUrl || req.body.thumbnailFileName) {
         const rawThumb = req.body.thumbnailUrl || req.body.thumbnailFileName;
         thumbnail = rawThumb.startsWith('http') ? rawThumb : getMediaUrl(rawThumb);
      }
    }
    // Route B: Legacy Multipart Form Data (Fallback)
    else if (req.file) {
      const fileName = `chat_media/chat_${Date.now()}_${req.file.originalname}`;
      const blob = bucket.file(fileName);
      await blob.save(req.file.buffer, {
        metadata: {
          contentType: req.file.mimetype,
          cacheControl: CACHE_CONTROL_IMMUTABLE,
        },
        resumable: req.file.buffer.length > 5 * 1024 * 1024,
      });
      mediaUrl = getMediaUrl(fileName);
      const mime = req.file.mimetype;
      
      if (mime.startsWith("image")) {
        finalType = "image";
      } 
      else if (mime.startsWith("audio")) {
        finalType = "audio";
        try {
          const tempAudioPath = path.join(os.tmpdir(), `chat_a_${Date.now()}.mp3`);
          fs.writeFileSync(tempAudioPath, req.file.buffer);

          duration = await new Promise((resolve, reject) => {
            ffmpeg.ffprobe(tempAudioPath, (err, metadata) => {
              if (err) {
                reject(err);
              } else {
                const exactDuration = metadata.format.duration;
                resolve(exactDuration ? Math.round(exactDuration) : null);
              }
            });
          });
          if (fs.existsSync(tempAudioPath)) fs.unlinkSync(tempAudioPath);
        } catch (e) {
          console.error("⚠️ Audio duration calculation failed:", e);
        }
      } 
      else if (mime.startsWith("video")) {
        finalType = "video";
        try {
          const tempVideoPath = path.join(os.tmpdir(), `chat_v_${Date.now()}.mp4`);
          const tempThumbPath = path.join(os.tmpdir(), `chat_t_${Date.now()}.jpg`);
          fs.writeFileSync(tempVideoPath, req.file.buffer);

          await new Promise((resolve, reject) => {
            ffmpeg(tempVideoPath)
              .inputOptions('-threads 2')
              .screenshots({
                count: 1,
                timemarks: ['00:00:01'],
                filename: path.basename(tempThumbPath),
                folder: os.tmpdir(),
                size: '320x?'
              })
              .on('end', resolve)
              .on('error', reject);
          });

          const thumbFileName = `chat_thumbnails/t_${Date.now()}.jpg`;
          const thumbBlob = bucket.file(thumbFileName);
          await thumbBlob.save(fs.readFileSync(tempThumbPath), {
            metadata: {
              contentType: 'image/jpeg',
              cacheControl: CACHE_CONTROL_IMMUTABLE,
            },
            resumable: false,
          });
          thumbnail = getMediaUrl(thumbFileName);

          if (fs.existsSync(tempVideoPath)) fs.unlinkSync(tempVideoPath);
          if (fs.existsSync(tempThumbPath)) fs.unlinkSync(tempThumbPath);
        } catch (e) {
          console.error("⚠️ Chat video thumbnail generation failed:", e);
        }
      }
    }

    // 3. FIND OR CREATE CONVERSATION
    let conversation = null;

    if (conversationId) {
      conversation = await Conversation.findByPk(conversationId, { transaction });
    }

    if (!conversation) {
      conversation = await findSharedConversation(senderId, receiverId, transaction);
    }

    if (!conversation) {
      const follow = await Follower.findOne({
        where: { followerId: receiverId, followingId: senderId, status: "accepted" },
        transaction
      });

      conversation = await Conversation.create({ isRequest: !follow }, { transaction });
      await ConversationParticipant.bulkCreate([
        { conversationId: conversation.id, userId: senderId },
        { conversationId: conversation.id, userId: receiverId }
      ], { transaction });
    }

    let populatedReplyTo = null;
    if (cleanReplyToId) {
      const originalMessage = await Message.findOne({
        where: { id: cleanReplyToId, conversationId: conversation.id },
        include: getReplyIncludeConfig().include,
        transaction
      });

      if (!originalMessage) {
        await transaction.rollback();
        return res.status(400).json({ success: false, message: "Referenced reply message not found in this conversation" });
      }

      populatedReplyTo = sanitizeReplyObject(originalMessage);
    }

    // 4. CREATE MESSAGE
    const message = await Message.create({
      conversationId: conversation.id,
      senderId,
      receiverId,
      content: finalType === "shared_post" ? "Shared a post" : (content || ""),
      mediaUrl,
      thumbnail,
      duration,
      type: finalType,
      postId: cleanUuidInput(postId),
      replyToId: cleanReplyToId,
      status: "sent"
    }, { transaction });

    // 5. UPDATE CONVERSATION PREVIEW
    const lastMsgPreview = finalType === "shared_post"
      ? "🔗 Post"
      : (content || (finalType === "image" ? "📸 Image" : finalType === "audio" ? "🎤 Audio" : finalType === "doodle" ? "🎨 Doodle" : "🎬 Video"));

    await conversation.update({
      lastMessage: lastMsgPreview,
      lastMessageAt: new Date()
    }, { transaction });

    await transaction.commit();

    // 🔥 FIX 1: Fetch exact sender details from DB so frontend doesn't crash on undefined
    const senderDetails = await User.findByPk(senderId, {
      attributes: ["id", "name", "username", "profilePhoto"]
    });

    const messageData = message.get({ plain: true });
    messageData.replyToId = cleanReplyToId;
    messageData.replyTo = populatedReplyTo;

    // 🔥 THE MAGIC FIX FOR FRONTEND CRASH
    messageData.sender = senderDetails ? senderDetails.get({ plain: true }) : null;

    if (clientMessageId) {
      messageData.clientMessageId = clientMessageId;
      messageData.tempId = clientMessageId;
    }

    await clearConversationCache(senderId, receiverId);

    try {
      // const io = getIO();
      // const onlineUsers = getOnlineUsers();
      // const isReceiverOnline = onlineUsers.has(receiverId);
      const io = getIO();
const isReceiverOnline = await isUserOnline(receiverId);

      if (isReceiverOnline) {
        messageData.status = "delivered";
        await Message.update({ status: "delivered" }, { where: { id: message.id } }).catch(() => {});
      }

      io.to(conversation.id).to(`user_${receiverId}`).to(`user_${senderId}`).emit("receive_message", messageData);

      if (isReceiverOnline) {
        io.to(`user_${senderId}`).emit("message_status_update", {
          messageId: message.id,
          clientMessageId: clientMessageId || undefined,
          tempId: clientMessageId || undefined,
          status: "delivered",
          conversationId: conversation.id
        });
      }
    } catch (socketErr) {
      console.error("⚠️ Socket delivery module failure:", socketErr.message);
    }

    // createNotification({
    //   senderId,
    //   receiverId,
    //   type: "MESSAGE",
    //   conversationId: conversation.id,
    //   messageContent: finalType === "shared_post" ? "Shared a post" : (content || ""),
    //   messageType: finalType
    // }).catch(() => {});
    setTimeout(async () => {
      try {
        await createNotification({
          senderId,
          receiverId,
          type: "MESSAGE",
          conversationId: conversation.id,
          messageContent: finalType === "shared_post" ? "Shared a post" : (content || ""),
          messageType: finalType
        });
      } catch (pushErr) {
        // Now it catches the Push Error cleanly without affecting the socket!
        console.error("⚠️ Push Notification failed (Ignored):", pushErr.message || pushErr);
      }
    }, 100); // Small 100ms delay

    return res.json({
      success: true,
      conversationId: conversation.id,
      clientMessageId: clientMessageId || undefined,
      tempId: clientMessageId || undefined,
      message: messageData
    });

  } catch (err) {
    await transaction.rollback();
    console.error("🔥 SEND CRITICAL SYSTEM REJECTION:", err);
    return res.status(500).json({ success: false, message: "Send message failed", error: err.message });
  }
};


// ============================================================
// 🔥 SEND CARD MESSAGE (Supports Direct JSON & Legacy Multipart)
// ============================================================
export const sendCardMessage = async (req, res) => {
  try {
    const senderId = req.user.id;
    const {
      cardType,
      caption,
      doodleData,
      audioTrimStart,
      audioDuration,
      replyToId
    } = req.body;

    const cleanReplyToId = cleanUuidInput(replyToId || req.body?.replyTo?.id);
    const clientMessageId = extractClientMessageId(req.body);

    console.log("📨 [sendCardMessage] Incoming body:", JSON.stringify(req.body));

    let { receiverId, conversationId } = await resolveChatTargets({
      senderId,
      body: req.body,
      params: req.params,
      query: req.query,
      cleanReplyToId
    });

    if (!receiverId || !cardType) {
      return res.status(400).json({ success: false, message: "Missing required fields (receiverId or cardType)" });
    }

    if ((req.body.replyToId || req.body?.replyTo?.id) && !cleanReplyToId) {
      return res.status(400).json({ success: false, message: "Invalid replyToId format" });
    }

    const blockCheck = await Block.findOne({
      where: {
        [Op.or]: [
          { blockerId: senderId, blockedId: receiverId },
          { blockerId: receiverId, blockedId: senderId }
        ]
      }
    });

    if (blockCheck) {
      return res.status(403).json({ success: false, message: "Message cannot be sent due to block status." });
    }

    let conversation = conversationId ? await Conversation.findByPk(conversationId) : null;
    if (!conversation) {
      conversation = await findSharedConversation(senderId, receiverId);
    }
    if (!conversation) {
      const follow = await Follower.findOne({
        where: { followerId: receiverId, followingId: senderId, status: "accepted" }
      });
      conversation = await Conversation.create({ isRequest: !follow });
      await ConversationParticipant.bulkCreate([
        { conversationId: conversation.id, userId: senderId },
        { conversationId: conversation.id, userId: receiverId }
      ]);
    }
    conversationId = conversation.id;

    let populatedReplyTo = null;
    if (cleanReplyToId) {
      const originalMessage = await Message.findOne({
        where: { id: cleanReplyToId, conversationId },
        include: getReplyIncludeConfig().include
      });

      if (!originalMessage) {
        return res.status(400).json({ success: false, message: "Referenced reply message not found in this conversation" });
      }

      populatedReplyTo = sanitizeReplyObject(originalMessage);
    }

    // 🚀 PRO-LEVEL: PARALLEL MEDIA & AUDIO PROCESSING (JSON & Multipart)
    const processMainMedia = async () => {
      // 1. Direct JSON Upload check
      if (req.body.mainMediaUrl || req.body.uploadedImageName) {
        const raw = req.body.mainMediaUrl || req.body.uploadedImageName;
        return raw.startsWith('http') ? raw : getMediaUrl(raw);
      }

      // 2. Fallback Multipart (Compressed WebP + Immutable Cache for Fast Card Sync)
      if (cardType === "image" && req.files?.image) {
        const imageFile = req.files.image[0];
        let uploadBuffer = imageFile.buffer;
        let contentType = imageFile.mimetype || "image/jpeg";
        let ext = ".jpg";

        try {
          uploadBuffer = await sharp(imageFile.buffer)
            .rotate()
            .resize({ width: 1080, height: 1920, fit: "inside", withoutEnlargement: true })
            .webp({ quality: 80 })
            .toBuffer();
          contentType = "image/webp";
          ext = ".webp";
        } catch (imgErr) {
          console.warn("⚠️ [CARD IMAGE OPTIMIZE FALLBACK] Using original buffer:", imgErr.message);
        }

        const fileName = `message_images/card_${senderId}_${Date.now()}${ext}`;
        const blob = bucket.file(fileName);
        await blob.save(uploadBuffer, {
          metadata: {
            contentType,
            cacheControl: CACHE_CONTROL_IMMUTABLE,
          },
          resumable: false,
        });
        return getMediaUrl(fileName);
      } 
      if (cardType === "doodle" && doodleData) {
        const parsedDoodlePaths = typeof doodleData === "string" ? JSON.parse(doodleData) : doodleData;
        if (Array.isArray(parsedDoodlePaths) && parsedDoodlePaths.length > 0) {
          const imageBuffer = await generateDoodleImage(parsedDoodlePaths); 
          if (imageBuffer) {
            const fileName = `message_doodles/card_${senderId}_${Date.now()}.webp`;
            const blob = bucket.file(fileName);
            await blob.save(imageBuffer, {
              metadata: {
                contentType: 'image/webp',
                cacheControl: CACHE_CONTROL_IMMUTABLE,
              },
              resumable: false,
            });
            return getMediaUrl(fileName);
          }
        }
      }
      return null;
    };

    const processAudio = async () => {
      // 1. Direct JSON Upload check
      if (req.body.audioUrl || req.body.uploadedAudioName) {
        const raw = req.body.audioUrl || req.body.uploadedAudioName;
        return {
          url: raw.startsWith('http') ? raw : getMediaUrl(raw),
          duration: parseFloat(req.body.audioDuration || 0)
        };
      }

      // 2. Fallback Multipart
      if (req.files && req.files.audio && req.files.audio.length > 0) {
        const audioFile = req.files.audio[0];
        const originalExt = path.extname(audioFile.originalname || "").toLowerCase() || ".mp3";
        const outExt = ".m4a";

        const tempAudioPath = path.join(os.tmpdir(), `temp_card_a_${Date.now()}${originalExt}`);
        const processedAudioPath = path.join(os.tmpdir(), `proc_card_a_${Date.now()}${outExt}`);
        let uploadBuffer = audioFile.buffer;
        let finalContentType = "audio/mp4";
        let localDuration = 0;

        const rawStart = audioTrimStart ?? req.body.trimStartSecs ?? req.body.trimStart ?? req.body.bgmTrimStart ?? req.body.startTime ?? 0;
        const rawDuration = audioDuration ?? req.body.durationSecs ?? req.body.trimDuration ?? req.body.bgmDuration ?? req.body.duration ?? null;
        const rawEnd = req.body.audioTrimEnd ?? req.body.trimEndSecs ?? req.body.trimEnd ?? req.body.endTime ?? null;

        let trimStart = parseFloat(rawStart);
        if (isNaN(trimStart) || trimStart < 0) trimStart = 0;

        let trimDuration = rawDuration !== null && rawDuration !== undefined ? parseFloat(rawDuration) : null;
        if (trimDuration !== null && (isNaN(trimDuration) || trimDuration <= 0)) {
          trimDuration = null;
        }

        if (!trimDuration && rawEnd !== null && rawEnd !== undefined) {
          const parsedEnd = parseFloat(rawEnd);
          if (!isNaN(parsedEnd) && parsedEnd > trimStart) {
            trimDuration = parsedEnd - trimStart;
          }
        }

        try {
          fs.writeFileSync(tempAudioPath, audioFile.buffer);

          const sourceDuration = await new Promise((resolve) => {
            ffmpeg.ffprobe(tempAudioPath, (err, metadata) => {
              if (err || !metadata?.format?.duration) resolve(0);
              else resolve(parseFloat(metadata.format.duration) || 0);
            });
          });

          if (sourceDuration > 0 && trimStart >= sourceDuration) {
            trimStart = 0;
          }

          if (sourceDuration > 0 && trimDuration && (trimStart + trimDuration > sourceDuration)) {
            trimDuration = Math.max(0.5, sourceDuration - trimStart);
          }

          await new Promise((resolve, reject) => {
            let ffCommand = ffmpeg(tempAudioPath);
            if (trimStart > 0) ffCommand = ffCommand.setStartTime(trimStart);
            if (trimDuration && trimDuration > 0) ffCommand = ffCommand.setDuration(trimDuration);
            ffCommand.outputOptions(['-c:a', 'aac', '-b:a', '128k', '-vn', '-movflags', '+faststart'])
              .save(processedAudioPath).on('end', resolve).on('error', reject);
          });

          uploadBuffer = fs.readFileSync(processedAudioPath);
          localDuration = await new Promise((resolve) => {
            ffmpeg.ffprobe(processedAudioPath, (err, metadata) => {
              if (err || !metadata?.format?.duration) resolve(trimDuration ? Math.round(trimDuration) : 0);
              else resolve(Math.round(parseFloat(metadata.format.duration)));
            });
          });

        } catch (e) {
          finalContentType = audioFile.mimetype || "audio/mp4";
          localDuration = await new Promise((resolve) => {
            ffmpeg.ffprobe(tempAudioPath, (err, metadata) => {
              if (err || !metadata?.format?.duration) resolve(0);
              else resolve(Math.round(parseFloat(metadata.format.duration)));
            });
          });
        } finally {
          if (fs.existsSync(tempAudioPath)) fs.unlinkSync(tempAudioPath);
          if (fs.existsSync(processedAudioPath)) fs.unlinkSync(processedAudioPath);
        }

        const fileName = `message_audios/card_${senderId}_${Date.now()}_audio${outExt}`;
        const blob = bucket.file(fileName);
        await blob.save(uploadBuffer, {
          metadata: {
            contentType: finalContentType,
            cacheControl: CACHE_CONTROL_IMMUTABLE,
          },
          resumable: false,
        });
        return { url: getMediaUrl(fileName), duration: localDuration };
      }
      return { url: null, duration: 0 };
    };

    // 🔥 EXECUTE BOTH UPLOADS IN PARALLEL (Cuts wait time in half)
    const [mainMediaUrl, audioData] = await Promise.all([
      processMainMedia(),
      processAudio()
    ]);

    const finalAudioUrl = audioData.url;
    const finalAudioDuration = audioData.duration;

    let parsedDoodleData = null;
    if (cardType === "doodle" && doodleData) {
      parsedDoodleData = typeof doodleData === "string" ? JSON.parse(doodleData) : doodleData;
    }

    const cardPayload = [{
      type: cardType,
      mediaUrl: mainMediaUrl,
      caption: caption || "",
      audioUrl: finalAudioUrl,
      audioDuration: finalAudioDuration,
      doodleData: parsedDoodleData
    }];

    const message = await Message.create({
      conversationId,
      senderId,
      receiverId,
      type: "card",
      cardSlides: cardPayload,
      replyToId: cleanReplyToId,
      status: "sent"
    });

    await Conversation.update({
      lastMessage: `🖼️ Sent a ${cardType} card`,
      lastMessageAt: new Date()
    }, { where: { id: conversationId } });

    const messageData = message.get({ plain: true });
    messageData.replyToId = cleanReplyToId;
    messageData.replyTo = populatedReplyTo;

    if (clientMessageId) {
      messageData.clientMessageId = clientMessageId;
      messageData.tempId = clientMessageId;
    }

    await clearConversationCache(senderId, receiverId);

    try {
      // const io = getIO();
      // const onlineUsers = getOnlineUsers();
      // const isReceiverOnline = onlineUsers.has(receiverId);
      const io = getIO();
      const isReceiverOnline = await isUserOnline(receiverId);  


      if (isReceiverOnline) {
        messageData.status = "delivered";
        await Message.update({ status: "delivered" }, { where: { id: message.id } }).catch(() => {});
      }

      io.to(conversationId).to(`user_${receiverId}`).to(`user_${senderId}`).emit("receive_message", messageData);

      if (isReceiverOnline) {
        io.to(`user_${senderId}`).emit("message_status_update", {
          messageId: message.id,
          clientMessageId: clientMessageId || undefined,
          tempId: clientMessageId || undefined,
          status: "delivered",
          conversationId
        });
      }
    } catch (socketErr) {
      console.error("⚠️ Card Socket delivery failed:", socketErr.message);
    }

    createNotification({
      senderId,
      receiverId,
      type: "MESSAGE",
      conversationId: conversationId,
      messageContent: caption || `Sent a ${cardType} card`,
      messageType: "card"
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      conversationId,
      clientMessageId: clientMessageId || undefined,
      tempId: clientMessageId || undefined,
      message: messageData
    });

  } catch (error) {
    console.error("🔥 Send Card Message Error:", error);
    return res.status(500).json({ success: false, message: "Internal Server Error" });
  }
};

// ============================================================
// MARK SEEN
// ============================================================
export const markSeen = async (req, res) => {
  try {
    const rawParamId = req.params.conversationId;
    const userId = req.user.id;

    const { isValidFormat, conversation, peerUserId } = await resolveConversationFromParam(rawParamId, userId);

    if (!isValidFormat) {
      return res.status(400).json({ success: false, message: "Invalid conversationId format" });
    }

    if (!conversation) {
      return res.json({ success: true, conversationId: null, receiverId: peerUserId });
    }

    const realConversationId = conversation.id;

    const [updatedCount] = await Message.update(
      { status: "seen" },
      {
        where: {
          conversationId: realConversationId,
          senderId: { [Op.ne]: userId },
          status: { [Op.ne]: "seen" }
        }
      }
    );

    if (updatedCount > 0) {
      await clearConversationCache(userId, peerUserId);
    }

    try {
      const io = getIO();
      if (io) {
        io.to(realConversationId)
          .to(rawParamId)
          .emit("messages_seen", { conversationId: realConversationId, userId });
      }
    } catch (socketErr) {
      console.error("⚠️ Socket emit failed in markSeen:", socketErr.message);
    }

    return res.json({ success: true, conversationId: realConversationId, receiverId: peerUserId });

  } catch (err) {
    console.error("🔥 SEEN ERROR:", err);
    return res.status(500).json({ success: false, message: "Seen failed", error: err.message });
  }
};

// ============================================================
// GET MESSAGES
// ============================================================
export const getMessages = async (req, res) => {
  try {
    const rawParamId = req.params.conversationId;
    const userId = req.user?.id;

    const { isValidFormat, conversation, isParticipant, peerUserId } = await resolveConversationFromParam(rawParamId, userId);

    if (!isValidFormat) {
      return res.status(400).json({ success: false, message: "Invalid conversationId format" });
    }

    if (!conversation) {
      return res.json({
        success: true,
        conversationId: null,
        receiverId: peerUserId,
        count: 0,
        messages: []
      });
    }

    if (userId && !isParticipant) {
      return res.status(403).json({
        success: false,
        message: "Not authorized to view this conversation"
      });
    }

    const realConversationId = conversation.id;

    // try {
    //   const io = getIO();
    //   const onlineUsers = getOnlineUsers();
    //   const userSocketSet = userId ? onlineUsers.get(userId) : null;
    //   if (userSocketSet && typeof userSocketSet.forEach === "function") {
    //     userSocketSet.forEach((sid) => {
    //       io.sockets.sockets.get(sid)?.join(realConversationId);
    //     });
    //   }
    // } catch (_) {}
    try {
  if (userId) {
    await joinUserSocketsToRoom(userId, realConversationId);
  }
} catch (_) {}

    const messages = await Message.findAll({
      where: { conversationId: realConversationId },
      order: [["createdAt", "ASC"], ["id", "ASC"]],
      include: [
        {
          model: Post,
          as: "post",
          attributes: ["id", "mediaUrls", "caption", "thumbnail", "type"], 
          required: false,
          include: [
            {
              model: User,
              as: "author",
              attributes: ["id", "username", "profilePhoto"],
              required: false
            }
          ]
        },
        getReplyIncludeConfig()
      ]
    });

    const formattedMessages = messages.map(formatMessagePayload);

    return res.json({
      success: true,
      conversationId: realConversationId,
      receiverId: peerUserId,
      count: formattedMessages.length,
      messages: formattedMessages
    });

  } catch (error) {
    console.error("🔥 GET MESSAGES ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch messages", error: error.message });
  }
};

// ============================================================
// EDIT MESSAGE
// ============================================================
export const editMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    const { content } = req.body;
    const message = await Message.findByPk(messageId, {
      include: [getReplyIncludeConfig()]
    });

    if (!message || message.senderId !== req.user.id) {
      return res.status(403).json({ message: "Not allowed" });
    }

    await message.update({ content });
    const updatedPayload = formatMessagePayload(message);

    try {
      getIO()
        .to(message.conversationId)
        .to(`user_${message.receiverId}`)
        .to(message.receiverId)
        .emit("message_updated", updatedPayload);
    } catch (e) {
      console.error("Socket emit failed:", e.message);
    }

    res.json({ success: true, message: updatedPayload });
  } catch (err) {
    res.status(500).json({ message: "Edit failed" });
  }
};

// ============================================================
// DELETE (UNSEND) MESSAGE
// ============================================================
export const deleteMessage = async (req, res) => {
  try {
    const { messageId } = req.params;

    if (!validateUUID(messageId)) {
      return res.status(400).json({ success: false, message: "Invalid messageId format" });
    }

    const message = await Message.findByPk(messageId);

    if (!message) {
      return res.status(404).json({ success: false, message: "Message not found" });
    }

    if (String(message.senderId) !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: "Not allowed to delete this message" });
    }

    await message.update({ 
      status: "deleted",
      content: "🚫 This message was deleted",
      mediaUrl: null,
      thumbnail: null,
      cardSlides: null,
      duration: null,
      type: "text"
    });

    const conversation = await Conversation.findByPk(message.conversationId);
    if (conversation) {
      const lastMsg = await Message.findOne({
        where: { conversationId: message.conversationId },
        order: [["createdAt", "DESC"]],
        raw: true
      });
      
      if (lastMsg && String(lastMsg.id) === String(messageId)) {
        await conversation.update({ lastMessage: "🚫 This message was deleted" });
        await clearConversationCache(req.user.id, message.receiverId);
      }
    }

    try {
      getIO()
        .to(message.conversationId)
        .to(`user_${message.receiverId}`)
        .to(message.receiverId)
        .emit("message_deleted", { 
          messageId, 
          conversationId: message.conversationId 
        });
    } catch (e) {
      console.error("Socket emit failed:", e.message);
    }

    res.json({ success: true, messageId });
  } catch (err) {
    console.error("🔥 Delete Message Error:", err);
    res.status(500).json({ success: false, message: "Delete failed" });
  }
};

// ============================================================
// ACCEPT REQUEST
// ============================================================
export const acceptRequest = async (req, res) => {
  try {
    const { conversationId } = req.params;
    const conversation = await Conversation.findByPk(conversationId);

    if (!conversation) {
      return res.status(404).json({ success: false, message: "Not found" });
    }

    await conversation.update({ isRequest: false });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false });
  }
};

// ============================================================
// REJECT REQUEST
// ============================================================
export const rejectRequest = async (req, res) => {
  try {
    await Conversation.destroy({ where: { id: req.params.conversationId } });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false });
  }
};

// ============================================================
// REACT TO MESSAGE
// ============================================================
export const reactToMessage = async (req, res) => {
  try {
    const { messageId } = req.params;
    const { emoji } = req.body;
    const userId = String(req.user.id);

    if (!validateUUID(messageId)) {
      return res.status(400).json({ success: false, message: "Invalid messageId format" });
    }

    const message = await Message.findByPk(messageId);
    if (!message) {
      return res.status(404).json({ success: false, message: "Message not found" });
    }

    if (String(message.senderId) !== userId && String(message.receiverId) !== userId) {
      return res.status(403).json({ success: false, message: "Not authorized to react to this message" });
    }

    const currentReactions = message.reactions || {};

    if (emoji) {
      currentReactions[userId] = emoji;
    } else {
      delete currentReactions[userId];
    }

    message.reactions = currentReactions;
    message.changed('reactions', true);
    await message.save();

    try {
      getIO()
        .to(message.conversationId)
        .to(`user_${message.receiverId}`)
        .to(message.senderId)
        .emit("message_reaction", {
          messageId,
          conversationId: message.conversationId,
          reactions: currentReactions
        });
    } catch (e) {
      console.error("Socket emit failed for reaction:", e.message);
    }

    return res.json({ success: true, messageId, reactions: currentReactions });
  } catch (err) {
    console.error("🔥 React to Message Error:", err);
    return res.status(500).json({ success: false, message: "Failed to save reaction" });
  }
};