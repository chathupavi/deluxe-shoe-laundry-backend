// ----------------- Load Environment Variables -----------------
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const sanitize = require("sanitize-html");
const rateLimit = require('express-rate-limit');
const admin = require('firebase-admin');
const path = require('path');
const axios = require("axios");
const { randomInt } = require("node:crypto");

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
const jwt = require("jsonwebtoken");

// ----------------- Initialize Firebase Admin SDK -----------------
// Cloud Run uses its attached runtime service account (ADC).
// Local development keeps the existing private JSON key configuration.
const projectId = "deluxe-shoe-laundry";
const isCloudRun = Boolean(process.env.K_SERVICE);
const serviceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_KEY_PATH;

if (!admin.apps.length) {
  if (isCloudRun) {
    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId,
    });
    console.info("Firebase Admin initialized with Cloud Run ADC");
  } else if (serviceAccountPath) {
    const serviceAccount = require(path.resolve(serviceAccountPath));
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    console.info("Firebase Admin initialized with local credentials");
  } else {
    admin.initializeApp({
      credential: admin.credential.applicationDefault(),
      projectId,
    });
    console.info("Firebase Admin initialized with local ADC");
  }
}

const db = admin.firestore();

// ----------------- CORS -----------------
const allowedOrigins = [
  'http://localhost:5173', // local dev
  'https://deluxeshoelaundry.lk',
  'https://deluxe-shoe-laundry.firebaseapp.com',
  'https://deluxe-shoe-laundry.web.app',
  'https://deluxe-backend67--deluxe-shoe-laundry.asia-southeast1.hosted.app',
];

app.use(cors({
  origin: function(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Not allowed by CORS"));
    }
  },
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true // if using cookies or auth
}));


// ----------------- Rate Limiter -----------------
const verifyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 5,
  message: { error: 'Too many attempts, please try again later.' }
});

const feedbackLimiter = rateLimit({
  windowMs: 60 * 1000, 
  max: 10,           
  message: { error: "Too many feedback submissions, try again later." }
});

// ----------------- Verify API -----------------
app.post('/api/public/verify', verifyLimiter, async (req, res) => {
  try {
    const { jobNumber, securityCode } = req.body;
    console.log("--- DEBUG VERIFY ---");
    console.log("Incoming Origin:", req.get('origin'));
    console.log(`Job: '${jobNumber}'`);


    if (!jobNumber || !securityCode) {
      return res.status(400).json({ error: 'jobNumber and securityCode required' });
    }

    if (!/^[A-Z0-9]+$/.test(jobNumber) || !/^[0-9]{6}$/.test(securityCode)) {
      return res.status(400).json({ error: 'Invalid format' });
    }

    const snapshot = await db
      .collection('securityCodes')
      .where('orderId', '==', jobNumber)
      .limit(1)
      .get();

    if (snapshot.empty) {
      return res.status(401).json({ error: 'Invalid job number or code' });
    }

    const doc = snapshot.docs[0];
    const data = doc.data();

    if (data.securityCode !== securityCode) {
      console.warn('Failed verify attempt', {
        jobNumber,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        time: new Date().toISOString()
      });
      return res.status(401).json({ error: 'Invalid job number or code' });
    }

    // ✅ Generate temporary session token
    const token = jwt.sign(
      {
        jobNumber: data.orderId,
        customerName: data.customerName
      },
      process.env.JWT_SECRET,
      { expiresIn: '1h' } // token valid for 1 hour
    );

    return res.status(200).json({
      verified: true,
      orderId: data.orderId,
      customerName: data.customerName,
      token
    });

  } catch (err) {
    console.error('Error verifying:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

// ---------------- Middleware to verify security code in header ----------------
const verifySessionToken = (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const token = authHeader.split(" ")[1];

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.session = payload; 
    next();
  } catch (err) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
};

// ---------------- GET order details ----------------
app.get("/api/order/:jobNumber", verifySessionToken, async (req, res) => {
  const { jobNumber } = req.params;


  if (req.session.jobNumber !== jobNumber) {
    return res.status(403).json({ error: "Forbidden" });
  }

  try {
    const snapshot = await db
      .collection("orders")
      .where("orderId", "==", jobNumber)
      .limit(1)
      .get();

    if (snapshot.empty) return res.status(404).json({ error: "Order not found" });

    const orderData = snapshot.docs[0].data();
    res.status(200).json(orderData);
  } catch (err) {
    console.error("Error fetching order:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// ----------------- Verify API by urlVariable (SEPARATE) -----------------
app.post('/api/public/verify-by-url', verifyLimiter, async (req, res) => {
  try {
    const { urlVariable, securityCode } = req.body;

    console.log('--- DEBUG VERIFY BY URL ---');
    console.log('URL Variable:', urlVariable);

    if (!urlVariable || !securityCode) {
      return res.status(400).json({ error: 'urlVariable and securityCode required' });
    }

    const urlVar = String(urlVariable).trim();
    const code = String(securityCode).trim();

     if (
      !/^[A-Za-z0-9+/=_-]+$/.test(urlVar) ||
      !/^[0-9]{6}$/.test(code)
    ) {
      return res.status(400).json({ error: 'Invalid format' });
    }


    // 🔹 Find ANY security code under same urlVariable
    const snapshot = await db
      .collection('securityCodes')
      .where('urlVariable', '==', urlVariable)
      .get();

    if (snapshot.empty) {
      return res.status(401).json({ error: 'Invalid url or code' });
    }

    // 🔹 Check if ANY code matches
    const matched = snapshot.docs.find(
      doc => doc.data().securityCode === securityCode
    );

    if (!matched) {
      console.warn('Failed verify-by-url attempt', {
        urlVariable,
        ip: req.ip,
        userAgent: req.headers['user-agent'],
        time: new Date().toISOString()
      });

      return res.status(401).json({ error: 'Invalid url or code' });
    }

    const data = matched.data();

    // 🔹 Issue token scoped to urlVariable
    const token = jwt.sign(
      {
        urlVariable,
        customerName: data.customerName || null
      },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );

    return res.status(200).json({
      verified: true,
      urlVariable,
      customerName: data.customerName || null,
      token
    });

  } catch (err) {
    console.error('Error verifying by url:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});


// ---------------- GET multiple orders ----------------
app.get("/api/orders/by-url/:urlVariable", verifySessionToken, async (req, res) => {
  const { urlVariable } = req.params;

  // Optional: security check (if you store urlVariable in session)
  if (req.session.urlVariable !== urlVariable) {
    return res.status(403).json({ error: "Forbidden" });
  }

  try {
    const snapshot = await db
      .collection("orders")
      .where("urlVariable", "==", urlVariable)
      .get();

    if (snapshot.empty) {
      return res.status(404).json({ error: "No orders found" });
    }

    const orders = snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    }));

    res.status(200).json(orders);
  } catch (err) {
    console.error("Error fetching orders:", err);
    res.status(500).json({ error: "Server error" });
  }
});


// ---------------- Feedback API ----------------
app.post("/api/feedback", feedbackLimiter, async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const token = authHeader.split(" ")[1];

    let decodedToken;
    try {
      decodedToken = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(401).json({ error: "Invalid or expired token" });
    }

    const { jobNumber, customerName } = decodedToken;

    const { orderId, rating, comment, customer, shoeType } = req.body;

    if (!orderId || !rating) {
      return res.status(400).json({ error: "orderId and rating are required" });
    }

    if (typeof rating !== "number" || rating < 1 || rating > 5) {
      return res.status(400).json({ error: "Rating must be a number between 1 and 5" });
    }

 
     const feedbackData = {
       jobNumber: jobNumber || null,
       customerName: customerName || null,
     
       orderId: sanitize(String(orderId)),
       rating: Number(rating),
     
       comment: sanitize(String(comment || "")),
       customer: sanitize(String(customer || "")),
       shoeType: sanitize(String(shoeType || "")),
     
       submittedAt: admin.firestore.FieldValue.serverTimestamp(),
     };


    // ---- 4️⃣ Save to Firestore ----
    const docRef = await db.collection("feedback").add(feedbackData);

    return res.status(200).json({ success: true, id: docRef.id });
  } catch (err) {
    console.error("Error submitting feedback:", err);
    return res.status(500).json({ error: "Server error" });
  }
});


module.exports = app;

// ----------------- Dialog eSMS -----------------
// Reference belongs to this send attempt, not the server process.
function newSmsTransactionId() {
  return randomInt(100_000_000_000_000, 200_000_000_000_000);
}

function normalizeSmsMobile(value) {
  if (typeof value !== "string") return null;
  const match = value.replace(/[\s()-]/g, "")
    .match(/^(?:0|\+94|0094|94)?(7\d{8})$/);
  return match ? match[1] : null;
}

function providerCode(data) {
  const code = String(data?.errCode ?? data?.code ?? "");
  return /^[A-Za-z0-9_-]{1,20}$/.test(code) ? code : null;
}

function smsError(message, code, outcome = "failed", status = 502) {
  const error = new Error(message);
  error.smsCode = code;
  error.outcome = outcome;
  error.httpStatus = status;
  return error;
}

async function getAccessToken(username, password) {
  if (!username || !password) {
    throw smsError("eSMS credentials are not configured.", "ESMS_CONFIG", "failed", 503);
  }
  let response;
  try {
    response = await axios.post(
      "https://e-sms.dialog.lk/api/v2/user/login",
      { username, password },
      { headers: { "Content-Type": "application/json" }, timeout: 10000 }
    );
  } catch (err) {
    console.warn("eSMS login HTTP failure", { httpStatus: err.response?.status, providerCode: providerCode(err.response?.data) });
    throw smsError("Could not authenticate with Dialog eSMS.", "ESMS_LOGIN");
  }
  if (response.data?.status !== "success" || typeof response.data?.token !== "string" || !response.data.token.trim()) {
    const code = providerCode(response.data);
    throw smsError(`Dialog eSMS login failed${code ? ` (code ${code})` : ""}.`, code || "ESMS_LOGIN");
  }
  return response.data.token;
}

async function sendSMS(token, mobileList, message, mask, transactionId) {
  let response;
  try {
    response = await axios.post("https://e-sms.dialog.lk/api/v2/sms", {
      msisdn: mobileList.map(mobile => ({ mobile })),
      message,
      sourceAddress: mask,
      transaction_id: transactionId,
      payment_method: 0,
    }, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      timeout: 20000,
    });
  } catch (err) {
    console.warn("eSMS send HTTP failure", { transactionId, httpStatus: err.response?.status, providerCode: providerCode(err.response?.data) });
    // A lost response does not prove the provider did not accept the message.
    throw smsError("SMS acceptance could not be confirmed. Check the transaction before retrying.", "ESMS_UNCONFIRMED", "unknown", 502);
  }
  const result = response.data;
  if (result?.status !== "success") {
    const code = providerCode(result);
    if (["fail", "failed", "error"].includes(String(result?.status).toLowerCase())) {
      throw smsError(`Dialog eSMS rejected the request${code ? ` (code ${code})` : ""}.`, code || "ESMS_REJECTED");
    }
    throw smsError("Unexpected Dialog eSMS response. Check the transaction before retrying.", "ESMS_UNCONFIRMED", "unknown");
  }
  return result;
}

// Authentication: do not expose a paid arbitrary-SMS endpoint publicly.
async function requireSmsStaff(req, res, next) {
  const header = req.get("authorization") || "";
  const match = /^Bearer (\S+)$/i.exec(header);
  if (!match) return res.status(401).json({ success: false, error: "Staff sign-in required." });
  let user;
  try {
    user = await admin.auth().verifyIdToken(match[1], true);
  } catch (_) {
    return res.status(401).json({ success: false, error: "Staff session expired. Sign in again." });
  }
  try {
    const doc = await db.collection("users").doc(user.uid).get();
    const employee = doc.data();
    if (!doc.exists || employee?.active === false || employee?.isActive === false || employee?.disabled === true) {
      return res.status(403).json({ success: false, error: "Active employee account required." });
    }
    req.smsUser = user;
    return next();
  } catch (_) {
    return res.status(503).json({ success: false, error: "Unable to verify staff access." });
  }
}

const smsLimiter = rateLimit({
  windowMs: 60000,
  max: 30,
  keyGenerator: req => req.smsUser.uid,
  message: { success: false, error: "SMS rate limit reached. Try again later." },
});

app.post("/api/sms", requireSmsStaff, smsLimiter, async (req, res) => {
  const { phoneNumber, message } = req.body || {};
  const mobile = normalizeSmsMobile(phoneNumber);
  if (!mobile || typeof message !== "string" || !message.trim() || message.length > 1000) {
    return res.status(400).json({ success: false, error: "Valid Sri Lankan mobile and message (1–1000 characters) required." });
  }
  let transactionId = null;
  try {
    const token = await getAccessToken(process.env.ESMS_USER_NAME, process.env.ESMS_PASSWORD);
    transactionId = newSmsTransactionId();
    const result = await sendSMS(token, [mobile], message, "DELUXESHOE", transactionId);
    const rawCampaignId = result.data?.campaignId ?? result.campaignId;
    const campaignId = typeof rawCampaignId === "string" || typeof rawCampaignId === "number" ? String(rawCampaignId) : null;
    console.info("eSMS accepted", { transactionId, campaignId });
    return res.status(200).json({
      success: true,
      status: "accepted",
      id: String(transactionId),
      transactionId: String(transactionId),
      campaignId,
    });
  } catch (err) {
    const known = Boolean(err.smsCode);
    const code = known ? err.smsCode : "SMS_INTERNAL";
    const outcome = known ? err.outcome : (transactionId ? "unknown" : "failed");
    console.warn("eSMS request unsuccessful", { transactionId, code, outcome });
    return res.status(known ? err.httpStatus : 500).json({
      success: false,
      status: outcome,
      id: transactionId == null ? null : String(transactionId),
      code,
      error: known ? err.message : "Unable to confirm SMS submission.",
    });
  }
});

// ----------------- Promotional SMS API -----------------
// Keep the transactional /api/sms handler above unchanged.
require("./promotion-sms/register.cjs")({
  app,
  db,
  admin,
  getAccessToken,
  sendSMS,
  newSmsTransactionId,
});

// ----------------- Health Check / Root -----------------
app.get("/", (req, res) => {
  res.status(200).json({
    status: "ok",
    message: "Deluxe Shoe Laundry API is running",
    timestamp: new Date().toISOString()
  });
});



// ----------------- Start Server -----------------
const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});
