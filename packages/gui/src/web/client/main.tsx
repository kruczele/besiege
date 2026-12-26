import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "../../renderer/src/App.js";
import { fontsReady } from "../../renderer/src/theme.js";
import { webApi } from "./api.js";
import { Mobile } from "./Mobile.js";
import "../../renderer/src/fonts.css";
import "../../renderer/src/App.css";

window.api = webApi;

// The second half keeps a phone turned sideways on the phone layout.
const isPhone = matchMedia("(max-width: 40rem), (max-height: 30rem) and (pointer: coarse)").matches;

void fontsReady().then(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      {isPhone ? <Mobile /> : <App chrome={false} />}
    </StrictMode>,
  );
});
