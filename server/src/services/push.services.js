import admin from "../config/firebase.js";
import User from "../models/User.js";

export const sendPushNotification = async ({
  receiverId,
  title,
  body,
  data = {}
}) => {
  try {
    const user = await User.findByPk(receiverId);
    if (!user || !user.fcmToken) return;

    // FCM data me sabhi values string honi chahiye (warna error aata hai)
    const stringData = Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, String(value ?? "")])
    );

    const message = {
      token: user.fcmToken,
      notification: { title, body },
      data: {
        ...stringData,
        click_action: "FLUTTER_NOTIFICATION_CLICK"
      },
      android: {
        priority: "high",
        notification: {
          sound: "default"
        }
      },
      apns: {
        headers: {
          "apns-priority": "10" // iOS par instant delivery ke liye
        },
        payload: {
          aps: {
            sound: "default",        // iOS notification sound ke liye
            "content-available": 1   // React Native background handler ke liye
          }
        }
      }
    };

    const app = admin.apps.find(a => a.name === "[DEFAULT]");
    await admin.messaging(app).send(message);

  } catch (error) {
    console.error("Push Error:", error.message);

    // Agar user ne app uninstall kar di ya token expire ho gaya toh DB se purana token clear kar do
    if (
      error.code === "messaging/registration-token-not-registered" ||
      error.code === "messaging/invalid-registration-token"
    ) {
      await User.update({ fcmToken: null }, { where: { id: receiverId } });
      return;
    }

    throw error;
  }
};