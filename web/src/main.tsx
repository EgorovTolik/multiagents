import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
// WP-R2c/D3: ?token= *** URL страницы (LAN-сценарий) — до первого рендера.
import { adoptUrlToken } from "./api";
import "./index.css";

// Подхватить URL-токен ДО инициализации WS/REST: replaceState вычистит его из
// адресной строки; токен не логируется (см. api.ts adoptUrlToken).
adoptUrlToken();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
