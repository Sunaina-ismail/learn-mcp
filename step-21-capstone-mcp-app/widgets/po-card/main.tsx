import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import { PurchaseOrderCard } from "./PurchaseOrderCard";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PurchaseOrderCard />
  </StrictMode>,
);
