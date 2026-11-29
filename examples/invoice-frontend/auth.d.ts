export interface AuthConfig {
  authorizationUrl: string;
  tokenUrl: string;
  /** The frontend's client id from Builduo. */
  clientId: string;
  /** One of the frontend's redirect URLs, exactly. */
  redirectUri: string;
  /** The app's URL: the token is for this app. */
  resource: string;
  scope?: string;
  storage?: Storage;
  fetch?: typeof fetch;
}

export interface Auth {
  start(): Promise<string>;
  finish(callbackUrl: string): Promise<void>;
  token(): Promise<string | null>;
  refresh(): Promise<void>;
  signOut(): Promise<void>;
  readonly signedIn: boolean;
}

export declare function createAuth(config: AuthConfig): Auth;
