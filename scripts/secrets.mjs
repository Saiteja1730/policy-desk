// Prints two fresh secrets for SESSION_SECRET and MCP_ASSERTION_SECRET.
// Run: npm run secrets
import { randomBytes } from 'node:crypto';

const secret = () => randomBytes(32).toString('base64url');
console.log(`SESSION_SECRET=${secret()}`);
console.log(`MCP_ASSERTION_SECRET=${secret()}`);
