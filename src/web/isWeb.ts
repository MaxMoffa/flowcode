/** True in the browser build served by the Docker headless host (`npm run build:web`): no Tauri backend, one fixed remote host. */
export const isWeb = import.meta.env.MODE === "web";

/** The id of the one host the web UI talks to (the container serving the page). */
export const WEB_HOST_ID = "container";
