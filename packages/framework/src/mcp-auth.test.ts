import { describe, it, expect } from "vitest";
import {
  buildProtectedResourceMetadata,
  buildAuthServerMetadata,
} from "./mcp-auth.js";

describe("MCP OAuth Metadata", () => {
  const baseUrl = "https://app.example.com";

  describe("buildProtectedResourceMetadata (RFC 9728)", () => {
    it("returns the resource set to the base URL", () => {
      const meta = buildProtectedResourceMetadata(baseUrl);
      expect(meta.resource).toBe(baseUrl);
    });

    it("lists the base URL as the authorization server", () => {
      const meta = buildProtectedResourceMetadata(baseUrl);
      expect(meta.authorization_servers).toEqual([baseUrl]);
    });

    it("supports header-based bearer tokens", () => {
      const meta = buildProtectedResourceMetadata(baseUrl);
      expect(meta.bearer_methods_supported).toContain("header");
    });

    it("advertises mcp:tools scope", () => {
      const meta = buildProtectedResourceMetadata(baseUrl);
      expect(meta.scopes_supported).toContain("mcp:tools");
    });
  });

  describe("buildAuthServerMetadata (RFC 8414)", () => {
    it("sets the issuer to the base URL", () => {
      const meta = buildAuthServerMetadata(baseUrl);
      expect(meta.issuer).toBe(baseUrl);
    });

    it("points authorization_endpoint to better-auth social sign-in", () => {
      const meta = buildAuthServerMetadata(baseUrl);
      expect(meta.authorization_endpoint).toBe(
        `${baseUrl}/api/auth/sign-in/social`,
      );
    });

    it("points token_endpoint to better-auth token endpoint", () => {
      const meta = buildAuthServerMetadata(baseUrl);
      expect(meta.token_endpoint).toBe(`${baseUrl}/api/auth/token`);
    });

    it("supports authorization_code grant type", () => {
      const meta = buildAuthServerMetadata(baseUrl);
      expect(meta.grant_types_supported).toContain("authorization_code");
    });

    it("requires S256 code challenge method (PKCE)", () => {
      const meta = buildAuthServerMetadata(baseUrl);
      expect(meta.code_challenge_methods_supported).toContain("S256");
    });
  });
});
