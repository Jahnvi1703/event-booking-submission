import http from "k6/http";
import { check } from "k6";

export const options = {
  scenarios: {
    baseline_flash_sale: {
      executor: "shared-iterations",
      vus: 100,
      iterations: 1000,
      maxDuration: "2m",
    },
  },
};

const BASE_URL = __ENV.BASE_URL;
if (!BASE_URL) {
  throw new Error("Missing BASE_URL. Pass -e BASE_URL=https://your-app.onrender.com");
}

const EVENT_ID = Number(__ENV.EVENT_ID || 8);
const TOKEN = __ENV.AUTH_TOKEN || "";

export default function () {
  const payload = JSON.stringify({
    eventId: EVENT_ID,
    customerId: 1,
    userEmail: `baseline_${__VU}_${__ITER}@example.com`,
  });

  const params = {
    headers: {
      "Content-Type": "application/json",
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
  };

  const res = http.post(`${BASE_URL}/api/leanTickets`, payload, params);

  check(res, {
    "handled cleanly (201/202 or 409)": (r) =>
      r.status === 201 || r.status === 202 || r.status === 409,
  });
}