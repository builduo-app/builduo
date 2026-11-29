// Copy to config.js and fill in from your app's Connect tab in Builduo (Frontends section).
export default {
  /** Your app's document: get_project's `openapiUrl`. */
  openapiUrl: "https://invoices-k3f9.builduo.app/openapi.json",
  /** The frontend's client id (Connect tab → Frontends, or add_frontend over MCP). */
  clientId: "<frontend client id>",
  /** Must be one of the frontend's redirect URLs, exactly. */
  redirectUri: "http://localhost:5173/",
};
