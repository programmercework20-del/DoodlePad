import Share from "../../models/Share.js";
import Post from "../../models/Post.js";
import User from "../../models/User.js";
import sequelize from "../../config/db.js";

const APP_DOMAIN = (process.env.APP_URL || "https://doodlepad.in").replace(/\/+$/, "");
const PLAY_STORE_URL = "https://play.google.com/store/apps/details?id=com.doodlepad";

const escapeHtml = (value = "") =>
  String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

// =====================================================
// 1. RECORD SHARE & GENERATE URL (POST)
// =====================================================
export const sharePost = async (req, res) => {
  const postId = req.params.id;
  if (!postId) {
    return res.status(400).json({ success: false, message: "Post ID is required" });
  }

  const transaction = await sequelize.transaction();
  try {
    const userId = req.user.id;
    const { targetUserId, type = "external" } = req.body;

    const post = await Post.findByPk(postId, { transaction });
    if (!post || post.status !== "active") {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: "Post not found" });
    }

    // 1. Log the share
    await Share.create(
      {
        postId,
        userId,
        targetUserId: targetUserId || null,
        type,
      },
      { transaction }
    );

    // 2. Increment count safely
    const currentShares = Number(post.sharesCount) || 0;
    await post.increment("sharesCount", { transaction });
    await transaction.commit();

    // 3. Generate share URL on doodlepad.in
    const shareUrl = `${APP_DOMAIN}/posts/${encodeURIComponent(String(postId))}`;

    return res.json({
      success: true,
      message: "Post shared successfully",
      data: {
        shareUrl,
        sharesCount: currentShares + 1,
      },
    });
  } catch (error) {
    if (!transaction.finished) await transaction.rollback();
    console.error("🔥 POST SHARE ERROR:", error);
    return res.status(500).json({ success: false, message: "Failed to process share request" });
  }
};

// =====================================================
// 2. HANDLE OPENING THE SHARED LINK (GET)
// =====================================================
export const handleSharedLink = async (req, res) => {
  try {
    const postId = req.params.id;
    const safePostId = encodeURIComponent(String(postId));

    const post = await Post.findByPk(postId, {
      include: [
        {
          model: User,
          as: "author",
          attributes: ["name", "username", "profilePhoto"],
        },
      ],
    });

    if (!post || post.status !== "active") {
      return res.status(404).send("<h1>Oops! This post is no longer available.</h1>");
    }

    // 1. Data for Open Graph (WhatsApp / Social Preview Metadata)
    const rawTitle = `DoodlePad: Post by ${post.author?.name || "User"}`;
    const rawDescription = post.caption
      ? `${post.caption.substring(0, 100)}${post.caption.length > 100 ? "..." : ""}`
      : "Check out this amazing post on DoodlePad!";

    const firstMedia =
      Array.isArray(post.mediaUrls) && post.mediaUrls.length > 0
        ? typeof post.mediaUrls[0] === "string"
          ? post.mediaUrls[0]
          : post.mediaUrls[0]?.url
        : null;

    const rawImageUrl =
      post.thumbnail ||
      firstMedia ||
      post.author?.profilePhoto ||
      `${APP_DOMAIN}/default-logo.png`;

    const title = escapeHtml(rawTitle);
    const description = escapeHtml(rawDescription);
    const imageUrl = escapeHtml(rawImageUrl);
    const canonicalUrl = `${APP_DOMAIN}/posts/${safePostId}`;

    // 2. HTML Template with OG Meta Tags & Deep Link Redirect
    const htmlPreview = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>

  <meta property="og:type" content="website">
  <meta property="og:url" content="${canonicalUrl}">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:image" content="${imageUrl}">

  <script>
    window.onload = function() {
      var appScheme = "doodlepad://post/${safePostId}";
      var playStoreUrl = "${PLAY_STORE_URL}";
      var fallbackTimer = setTimeout(function() {
        if (!document.hidden) {
          window.location.href = playStoreUrl;
        }
      }, 2000);

      document.addEventListener("visibilitychange", function() {
        if (document.hidden) {
          clearTimeout(fallbackTimer);
        }
      });

      window.location.href = appScheme;
    };
  </script>
</head>
<body style="font-family: Arial, sans-serif; text-align: center; padding-top: 50px; background-color: #f4f4f4;">
  <h2>Opening DoodlePad...</h2>
  <p>If you are not redirected automatically, <a href="${PLAY_STORE_URL}">click here to download our app</a>.</p>
</body>
</html>`;

    // Allow inline redirect script & external OG preview styles only for this share page
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src * data:;"
    );
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(htmlPreview);
  } catch (error) {
    console.error("🔥 SHARE LINK PREVIEW ERROR:", error);
    return res.status(500).send("<h1>Something went wrong</h1>");
  }
};


// import Share from "../../models/Share.js";
// import Post from "../../models/Post.js";
// import User from "../../models/User.js";
// import sequelize from "../../config/db.js";

// // =====================================================
// // 1. RECORD SHARE & GENERATE URL (POST)
// // =====================================================
// export const sharePost = async (req, res) => {
//   const transaction = await sequelize.transaction(); // Pro-level safety
//   try {
//     const userId = req.user.id;
//     const { targetUserId, type = "external" } = req.body;
//     const postId = req.params.id;

//     if (!postId) {
//       return res.status(400).json({ success: false, message: "Post ID is required" });
//     }

//     const post = await Post.findByPk(postId, { transaction });
//     if (!post) {
//       await transaction.rollback();
//       return res.status(404).json({ success: false, message: "Post not found" });
//     }

//     // 1. Log the share
//     await Share.create({
//       postId,
//       userId,
//       targetUserId: targetUserId || null,
//       type
//     }, { transaction });

//     // 2. Increment count safely
//     await post.increment("sharesCount", { transaction });
//     await transaction.commit();

//     // 3. Generate the Pro-level share URL (Change domain based on environment)
//     // Ye link FE developer React Native me Share API ke through bhejega
//     // const backendDomain = process.env.API_BASE_URL || "https://api.doodlepad.in"; // Tumhara actual backend domain
//     const shareUrl = `https://doodlepad.programmerce.com/posts/${postId}`;

//     return res.json({
//       success: true,
//       message: "Post shared successfully",
//       data: {
//         shareUrl,
//         sharesCount: post.sharesCount + 1
//       }
//     });

//   } catch (error) {
//     if (!transaction.finished) await transaction.rollback();
//     console.error("🔥 POST SHARE ERROR:", error);
//     return res.status(500).json({ success: false, message: "Failed to process share request" });
//   }
// };


// // =====================================================
// // 2. HANDLE OPENING THE SHARED LINK (GET) - THE BUG FIX!
// // =====================================================
// export const handleSharedLink = async (req, res) => {
//   try {
//     const postId = req.params.id;

//     // Fetch post details for the WhatsApp Preview Card
//     const post = await Post.findByPk(postId, {
//       include: [{ model: User, as: 'author', attributes: ['name', 'username', 'profilePhoto'] }]
//     });

//     if (!post) {
//       return res.status(404).send("<h1>Oops! This post is no longer available.</h1>");
//     }

//     // 1. Data for Open Graph (WhatsApp Preview Metadata)
//     const title = `DoodlePad: Post by ${post.author?.name || 'User'}`;
//     const description = post.caption ? post.caption.substring(0, 100) + "..." : "Check out this amazing post on DoodlePad!";
//     // Make sure you replace 'mediaUrl' with whatever field holds your post image
// const imageUrl =
//   post.thumbnail ||
//   (Array.isArray(post.mediaUrls) && post.mediaUrls.length > 0
//     ? post.mediaUrls[0]
//     : null) ||
//   post.author?.profilePhoto ||
//   "https://doodlepad.programmerce.com/default-logo.png";
//     // 2. HTML Template generating Meta Tags & Deep Link JS
//     const htmlPreview = `
//     <!DOCTYPE html>
//     <html lang="en">
//     <head>
//         <meta charset="UTF-8">
//         <meta name="viewport" content="width=device-width, initial-scale=1.0">
//         <title>${title}</title>
        
//         <!-- 🔥 MAGIC FOR WHATSAPP/INSTA PREVIEWS -->
//         <meta property="og:type" content="website">
//         <meta
//   property="og:url"
//   content="https://doodlepad.programmerce.com/posts/${postId}"
// >
//         <meta property="og:title" content="${title}">
//         <meta property="og:description" content="${description}">
//         <meta property="og:image" content="${imageUrl}">
        
//         <!-- 🔥 MAGIC TO OPEN MOBILE APP AUTOMATICALLY -->
//         <script>
//             window.onload = function() {
//                 // Fe dev ko bolna React Native me ye scheme handle kare
//                 var appScheme = "doodlepad://post/${postId}"; 
//                 var playStoreUrl = "https://play.google.com/store/apps/details?id=com.programmerce.doodlepad";
                
//                 // 1. Pehle App open karne ki koshish karo
//                 window.location.href = appScheme;
                
//                 // 2. Agar app phone me nahi hai, toh 2 second baad Play Store bhej do
//                 setTimeout(function() {
//                     window.location.href = playStoreUrl;
//                 }, 2000);
//             };
//         </script>
//     </head>
//     <body style="font-family: Arial, sans-serif; text-align: center; padding-top: 50px; background-color: #f4f4f4;">
//         <h2>Opening DoodlePad... 🎨</h2>
//         <p>If you are not redirected automatically, <a href="https://play.google.com/store/apps/details?id=com.programmerce.doodlepad">click here to download our app</a>.</p>
//     </body>
//     </html>
//     `;

//     // 3. Return this HTML to the browser/WhatsApp crawler!
//     res.setHeader('Content-Type', 'text/html');
//     return res.send(htmlPreview);

//   } catch (error) {
//     console.error("🔥 SHARE LINK PREVIEW ERROR:", error);
//     res.status(500).send("<h1>Something went wrong</h1>");
//   }
// };
