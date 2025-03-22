import * as fs from 'fs';
import * as dotenv from 'dotenv';

export const loadSecretsJSONIfPresent = () => {
  // Parse SECRETS_JSON and write to .env
  if (process.env.SECRETS_JSON) {
    const secrets = JSON.parse(process.env.SECRETS_JSON);
    const envContent = Object.entries(secrets)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');
    fs.writeFileSync('.env', envContent);
  }

  // Load .env file
  dotenv.config();
};
