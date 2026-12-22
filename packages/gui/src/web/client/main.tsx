import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../renderer/src/App.js";
import { fontsReady } from "../../renderer/src/theme.js";
import { webApi } from "./api.js";
import "../../renderer/src/fonts.css";
import "../../renderer/src/App.css";

window.api = webApi;

void fontsReady().then(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App chrome={false} />
    </StrictMode>,
  );
});
