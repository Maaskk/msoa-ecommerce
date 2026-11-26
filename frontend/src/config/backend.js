const BACKEND_MODE = {
  AUTH: "rest",
  CATALOG: "rest",
  INVENTORY: "rest",
  ORDERS: "rest",
  PAYMENTS: "rest",
  SHIPPING: "rest",
};

const gateway = import.meta.env.VITE_GATEWAY_URL || "http://localhost:8080";
const directUrls = {
  AUTH: "http://localhost:8081",
  CATALOG: "http://localhost:8082",
  INVENTORY: "http://localhost:8083",
  ORDERS: "http://localhost:8084",
  PAYMENTS: "http://localhost:8085",
  SHIPPING: "http://localhost:8086",
};
const API_URLS = import.meta.env.VITE_DIRECT_SERVICES === "1"
  ? directUrls
  : Object.fromEntries(Object.keys(BACKEND_MODE).map((service) => [service, gateway]));

export { BACKEND_MODE, API_URLS };
