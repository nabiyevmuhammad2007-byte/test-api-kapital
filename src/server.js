const express = require("express");
const cors = require("cors");
const morgan = require("morgan");
const axios = require("axios");
const dotenv = require("dotenv");

dotenv.config();

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan("dev"));

const PORT = Number(process.env.PORT || 4000);
const KB_BASE_URL =
  process.env.KB_BASE_URL || "https://txpgtst.kapitalbank.az/api";
const KB_USERNAME = process.env.KB_USERNAME || "TerminalSys/kapital";
const KB_PASSWORD = process.env.KB_PASSWORD || "kapital123";
const DEFAULT_REDIRECT_URL =
  process.env.HPP_REDIRECT_URL ||
  `http://localhost:${PORT}/api/payments/callback`;

const kb = axios.create({
  baseURL: KB_BASE_URL,
  timeout: 30000,
  headers: {
    "Content-Type": "application/json",
  },
  auth: {
    username: KB_USERNAME,
    password: KB_PASSWORD,
  },
});

const callbackEvents = [];
const orderPasswords = new Map();

function normalizeAmount(value) {
  const n = Number(value);
  if (Number.isNaN(n) || n <= 0) {
    return null;
  }
  return n.toFixed(2);
}

function buildPaymentUrl(order) {
  if (!order || !order.id || !order.password || !order.hppUrl) {
    return null;
  }

  const hppBase = order.hppUrl.endsWith("/flex")
    ? order.hppUrl
    : `${order.hppUrl}/flex`;
  return `${hppBase}?id=${order.id}&password=${order.password}`;
}

function wrapAxiosError(error) {
  if (error.response?.data) {
    return {
      status: error.response.status,
      body: error.response.data,
    };
  }

  return {
    status: 500,
    body: {
      error: error.message || "Unexpected API error",
    },
  };
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    env: {
      kbBaseUrl: KB_BASE_URL,
      hasUsername: Boolean(KB_USERNAME),
      hasPassword: Boolean(KB_PASSWORD),
    },
  });
});

app.post("/api/payments/order", async (req, res) => {
  try {
    const {
      typeRid = "Order_SMS",
      amount = "1.00",
      currency = "AZN",
      language = "az",
      title = "Expo Demo",
      description = "Expo test payment",
      hppRedirectUrl = DEFAULT_REDIRECT_URL,
    } = req.body || {};

    const normalizedAmount = normalizeAmount(amount);
    if (!normalizedAmount) {
      return res
        .status(400)
        .json({ error: "Amount must be a positive number" });
    }

    const payload = {
      order: {
        typeRid,
        amount: normalizedAmount,
        currency,
        language,
        title,
        description,
        initiationEnvKind: "Browser",
        hppRedirectUrl,
      },
    };

    const { data } = await kb.post("/order", payload);
    const order = data?.order;

    if (!order?.id) {
      return res
        .status(502)
        .json({ error: "Invalid order response from Kapital Bank", raw: data });
    }

    if (order.password) {
      orderPasswords.set(String(order.id), order.password);
    }

    return res.json({
      success: true,
      order,
      paymentUrl: buildPaymentUrl(order),
    });
  } catch (error) {
    const wrapped = wrapAxiosError(error);
    return res.status(wrapped.status).json(wrapped.body);
  }
});

app.get("/api/payments/order/:id/payment-url", (req, res) => {
  const id = String(req.params.id);
  const password = orderPasswords.get(id);

  if (!password) {
    return res.status(404).json({
      error:
        "Password not found for this order. Recreate order or store it externally.",
    });
  }

  const hppUrl = process.env.HPP_URL || "https://txpgtst.kapitalbank.az/flex";
  const paymentUrl = `${hppUrl}?id=${id}&password=${password}`;
  return res.json({ paymentUrl, id, password });
});

app.get("/api/payments/order/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const full = String(req.query.full || "").toLowerCase() === "true";

    const params = full
      ? {
          tranDetailLevel: 2,
          tokenDetailLevel: 2,
          orderDetailLevel: 2,
        }
      : undefined;

    const { data } = await kb.get(`/order/${id}`, { params });
    return res.json(data);
  } catch (error) {
    const wrapped = wrapAxiosError(error);
    return res.status(wrapped.status).json(wrapped.body);
  }
});

app.post("/api/payments/order/:id/exec-tran", async (req, res) => {
  try {
    const { id } = req.params;
    const tran = req.body?.tran || { phase: "Single" };
    const { data } = await kb.post(`/order/${id}/exec-tran`, { tran });
    return res.json(data);
  } catch (error) {
    const wrapped = wrapAxiosError(error);
    return res.status(wrapped.status).json(wrapped.body);
  }
});

app.post("/api/payments/order/:id/refund", async (req, res) => {
  try {
    const { id } = req.params;
    const normalizedAmount = req.body?.amount
      ? normalizeAmount(req.body.amount)
      : null;

    const tran = {
      phase: "Single",
      type: "Refund",
    };

    if (normalizedAmount) {
      tran.amount = normalizedAmount;
    }

    const { data } = await kb.post(`/order/${id}/exec-tran`, { tran });
    return res.json(data);
  } catch (error) {
    const wrapped = wrapAxiosError(error);
    return res.status(wrapped.status).json(wrapped.body);
  }
});

app.post("/api/payments/order/:id/reversal", async (req, res) => {
  try {
    const { id } = req.params;
    const phase = req.body?.phase || "Single";
    const voidKind = req.body?.voidKind || "Full";
    const normalizedAmount = req.body?.amount
      ? normalizeAmount(req.body.amount)
      : null;

    const tran = {
      phase,
      voidKind,
    };

    if (normalizedAmount) {
      tran.amount = normalizedAmount;
    }

    const { data } = await kb.post(`/order/${id}/exec-tran`, { tran });
    return res.json(data);
  } catch (error) {
    const wrapped = wrapAxiosError(error);
    return res.status(wrapped.status).json(wrapped.body);
  }
});

app.all("/api/payments/callback", (req, res) => {
  const event = {
    time: new Date().toISOString(),
    method: req.method,
    query: req.query,
    body: req.body,
  };

  callbackEvents.unshift(event);
  if (callbackEvents.length > 50) {
    callbackEvents.pop();
  }

  res.status(200).json({ received: true, event });
});

app.get("/api/payments/callbacks", (_req, res) => {
  res.json({
    count: callbackEvents.length,
    items: callbackEvents,
  });
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res
    .status(500)
    .json({ error: "Unexpected server error", message: err.message });
});

function startServer() {
  app.listen(PORT, () => {
    console.log(`Backend API started on http://localhost:${PORT}`);
    console.log(`Using Kapital Bank base URL: ${KB_BASE_URL}`);
  });
}

if (require.main === module) {
  startServer();
}

module.exports = app;
