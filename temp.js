(async () => {
  const username = process.env.ESMS_USER_NAME; 
  const password = process.env.ESMS_PASSWORD; 

  const token = await getAccessToken(username, password);

  if (!token) return;

  await sendSMS(
    token,
    ["775190350"], // 9-digit numbers only (without +94 & without 0)
    "Hello from Node.js!",
    "DELUXESHOE",                 // Optional
    transactionId                  // Unique transaction ID
  );
})();

app.post("/api/sms", async (req, res) => {
  try {
    const { phoneNumber, message, transactionId } = req.body;

    if (!phoneNumber || !message || !transactionId) {
      return res.status(400).json({
        error: "phoneNumber, message, and transactionId are required",
      });
    }

    // Get token
    const username = process.env.ESMS_USER_NAME;
    const password = process.env.ESMS_PASSWORD;
    const token = await getAccessToken(username, password);

    if (!token) {
      return res.status(500).json({ error: "Failed to get access token" });
    }

    // Remove leading 0 if present (to match ESMS format)
    const formattedNumber = phoneNumber.replace(/^0/, "");

    // Send SMS
    const smsResult = await sendSMS(
      token,
      [formattedNumber],
      message,
      "DELUXESHOE",    // optional sender
      transactionId
    );

    res.json({ status: "success", data: smsResult });
  } catch (err) {
    console.error("Error sending SMS:", err);
    res.status(500).json({ status: "failed", error: err.message });
  }
});