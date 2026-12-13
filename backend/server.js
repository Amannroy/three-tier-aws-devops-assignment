
const fs = require("fs");
const express = require("express");
const { Pool } = require("pg");
require("dotenv").config();

const app = express();
app.use(express.json());

// --- Database SSL settings ---------------------------------------------
// AWS RDS PostgreSQL 16 requires SSL (default parameter rds.force_ssl = 1),
// so SSL is ON unless DB_SSL=false. Use DB_SSL=false only for a local
// database that has no SSL, such as PostgreSQL in Docker Compose.
const useSsl = process.env.DB_SSL !== "false";

// With SSL on, the backend verifies the database's certificate against the
// Amazon RDS certificate authority (CA) bundle, so it only talks to the real
// RDS database. Bundle download:
// https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem
const caFile = process.env.DB_SSL_CA_FILE || "/app/certs/global-bundle.pem";
const caFound = useSsl && fs.existsSync(caFile);

let ssl = false;
if (useSsl) {
  // rejectUnauthorized: true = refuse the connection if the certificate
  // cannot be verified. If the CA file is missing, verification fails and no
  // connection is made (fail closed); it never falls back to "no checking".
  ssl = { rejectUnauthorized: true };
  if (caFound) {
    ssl.ca = fs.readFileSync(caFile, "utf8");
  }
}

const pool = new Pool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  ssl,
  connectionTimeoutMillis: 3000
});

// An idle pooled connection can break (for example if the database restarts).
// Without this listener Node treats that as an unhandled error and the whole
// app crashes. With it, the error is logged and the pool reconnects on the
// next query.
pool.on("error", (error) => {
  console.error(`Database pool error: ${error.code || "-"}: ${error.message}`);
});

app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.status(200).json({
      status: "healthy",
      database: "connected"
    });
  } catch (error) {
    // Log the real reason so it appears in CloudWatch. PostgreSQL and TLS
    // error messages contain codes, host and user names, never the password.
    console.error(`Health check failed: database error ${error.code || "-"}: ${error.message}`);
    res.status(503).json({
      status: "unhealthy",
      database: "disconnected"
    });
  }
});

app.get("/api", (req, res) => {
  res.json({
    message: "Welcome to our three-tier application!"
  });
});

const PORT = process.env.PORT || 3000;

let sslMode = "off";
if (useSsl && caFound) {
  sslMode = `on, verifying certificate with ${caFile}`;
} else if (useSsl) {
  sslMode = `on, but CA file not found at ${caFile}; connections will be refused`;
}

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Backend running on port ${PORT} (database SSL: ${sslMode})`);
});
