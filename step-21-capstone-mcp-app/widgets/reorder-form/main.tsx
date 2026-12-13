import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/widget.css";
import { ReorderForm } from "./ReorderForm";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderForm />
  </StrictMode>,
);
