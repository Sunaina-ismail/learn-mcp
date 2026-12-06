import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import { EventsFeed } from "./EventsFeed";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <EventsFeed />
  </StrictMode>,
);
