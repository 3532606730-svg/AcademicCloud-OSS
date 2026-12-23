-- Online text recognition that an account connects itself, like its AI services: PaddleOCR, DeepSeek, Mistral or any model that reads images.
-- A service has its own sealed key, or it uses the key of an AI connection of the same account.
CREATE TABLE ocr_services (
  id TEXT NOT NULL CHECK (length(id) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  kind TEXT NOT NULL CHECK (kind IN ('paddleocr','deepseek','mistral','vision_model')),
  base_url TEXT NOT NULL CHECK (length(base_url) BETWEEN 1 AND 2048),
  model TEXT NOT NULL CHECK (length(model) <= 200),
  provider_id TEXT,
  price_per_thousand REAL CHECK (price_per_thousand IS NULL OR price_per_thousand >= 0),
  price_currency TEXT CHECK (price_currency IN ('CNY','USD')),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, provider_id) REFERENCES ai_model_providers(account_id, id) ON DELETE RESTRICT,
  CHECK ((price_per_thousand IS NULL) = (price_currency IS NULL))
) STRICT;

-- Same shape as the other sealed keys, so that one operation re-seals all of them. The key belongs to one origin.
CREATE TABLE ocr_service_credentials (
  handle TEXT NOT NULL UNIQUE CHECK (length(handle) BETWEEN 1 AND 128),
  account_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  credential_revision INTEGER NOT NULL CHECK (credential_revision BETWEEN 1 AND 9007199254740991),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 1 AND 2048),
  key_version TEXT NOT NULL CHECK (length(key_version) BETWEEN 1 AND 128),
  nonce BLOB NOT NULL CHECK (length(nonce) = 12),
  ciphertext BLOB NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 8192),
  tag BLOB NOT NULL CHECK (length(tag) = 16),
  PRIMARY KEY (account_id, service_id),
  FOREIGN KEY (account_id, service_id) REFERENCES ocr_services(account_id, id) ON DELETE CASCADE
) STRICT;
