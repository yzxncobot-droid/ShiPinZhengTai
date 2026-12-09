import { defineConfig } from "drizzle-kit";
import path from "path";

const connectionString =
  process.env.NEON_DATABASE_URL ??
  process.env.NETLIFY_DATABASE_URL ??
  process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("NEON_DATABASE_URL (or NETLIFY_DATABASE_URL / DATABASE_URL) must be set, ensure the database is provisioned");
}

export default defineConfig({
  schema: path.join(__dirname, "./src/schema/index.ts"),
  dialect: "postgresql",
  dbCredentials: {
    url: connectionString,
    ssl: true, // required for Neon PostgreSQL
  },
});
