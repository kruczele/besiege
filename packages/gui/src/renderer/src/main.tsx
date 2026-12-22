import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { fontsReady } from "./theme";
import "./fonts.css";
import "./App.css";

void fontsReady().then(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
