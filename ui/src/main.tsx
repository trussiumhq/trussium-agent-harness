/// <reference types="vite/client" />

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./FleetSettings.css";
import { identifyUiBuild } from "./UiBuildInfo";

// Read the module the tab is executing rather than asking the server what it
// would serve to a newly opened tab.
const uiBuild = identifyUiBuild(import.meta.url, import.meta.env.DEV);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App uiBuild={uiBuild} />
  </StrictMode>,
);
