import http from "k6/http";
import { check } from "k6";

export const options = {
  scenarios: {
    flash_sale: {
      executor: "shared-iterations",
      vus: 500,
      iterations: 5000,
      maxDuration: "2m",
      gracefulStop: "30s",
    },
  },
  thresholds: {
    checks: ["rate>0.90"],
  },
};

const BASE_URL = __ENV.BASE_URL;
if (!BASE_URL) {
  throw new Error("Missing BASE_URL. Pass -e BASE_URL=https://your-app.onrender.com");
}

const EVENT_ID = Number(__ENV.EVENT_ID || 9);
const TOKEN = __ENV.AUTH_TOKEN || "";

export default function () {
  const payload = JSON.stringify({
    eventId: EVENT_ID,
    customerId: 1,
    userEmail: `loadtest_${__VU}_${__ITER}@example.com`,
  });

  const params = {
    headers: {
      "Content-Type": "application/json",
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
  };

  const res = http.post(`${BASE_URL}/api/memoryTickets`, payload, params);

  check(res, {
    "handled cleanly (202 or 409)": (r) => r.status === 202 || r.status === 409,
  });
}