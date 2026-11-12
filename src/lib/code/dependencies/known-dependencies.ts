/**
 * The table that names an external dependency from a package name.
 *
 * An **external dependency** is something the repository's code talks to but
 * does not own: a third-party service, a cloud product, a database or a queue.
 * A package is evidence of one only when this table says so — `stripe` is
 * Stripe, `lodash` is nothing — so the table, not the detector, decides what
 * the detector can recognize. A package it does not list is reported as
 * unidentified, never guessed at.
 *
 * Identity stops at "service plus product" (`aws-s3`). Telling two buckets
 * apart needs configuration values, which detection never reads.
 *
 * `vendor` names the generic identity a product belongs to. A generic package
 * (`boto3`, an unlisted `@aws-sdk/client-*`) can only prove the vendor, and
 * scoring must not count that as a wrong answer when the product is known
 * (`scoreDetection`).
 */

export const DEPENDENCY_KINDS = ["service", "cloud", "database", "queue"] as const;
export type DependencyKind = (typeof DEPENDENCY_KINDS)[number];

/**
 * Where a package name was written. `python` is an import module path
 * (`google.cloud.storage`), which is not the PyPI distribution name
 * (`google-cloud-storage`); the two never share a namespace.
 */
export const ECOSYSTEMS = ["npm", "pypi", "python", "cargo"] as const;
export type Ecosystem = (typeof ECOSYSTEMS)[number];

export type DependencyIdentity = {
  /** Stable key: what gold names and what a cross-repository merge would join on. */
  id: string;
  name: string;
  kind: DependencyKind;
  vendor?: string;
};

type Patterns = Partial<Record<Ecosystem, readonly string[]>>;
export type KnownDependency = DependencyIdentity & { match: Patterns };

function dep(
  id: string,
  name: string,
  kind: DependencyKind,
  match: Patterns,
  vendor?: string,
): KnownDependency {
  return { id, name, kind, match, ...(vendor === undefined ? {} : { vendor }) };
}

/**
 * A pattern is an exact name, or a prefix ending in `*`. An exact name beats a
 * prefix and a longer prefix beats a shorter one, so `@aws-sdk/client-s3` is
 * AWS S3 while every other `@aws-sdk/*` is only AWS.
 */
export const KNOWN_DEPENDENCIES: readonly KnownDependency[] = [
  // AWS
  dep("aws", "AWS", "cloud", {
    npm: ["aws-sdk", "@aws-sdk/*"],
    pypi: ["boto3", "botocore", "aioboto3", "aiobotocore"],
    python: ["boto3", "botocore", "aioboto3", "aiobotocore"],
    cargo: ["aws-config", "aws-types", "aws-sdk-*", "rusoto-*"],
  }),
  dep("aws-s3", "AWS S3", "cloud", {
    npm: ["@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner", "@aws-sdk/lib-storage"],
    pypi: ["s3fs"],
    python: ["s3fs"],
    cargo: ["aws-sdk-s3", "rusoto-s3"],
  }, "aws"),
  dep("aws-dynamodb", "AWS DynamoDB", "database", {
    npm: ["@aws-sdk/client-dynamodb", "@aws-sdk/lib-dynamodb", "@aws-sdk/util-dynamodb"],
    cargo: ["aws-sdk-dynamodb", "rusoto-dynamodb"],
  }, "aws"),
  dep("aws-sqs", "AWS SQS", "queue", {
    npm: ["@aws-sdk/client-sqs", "sqs-consumer"],
    cargo: ["aws-sdk-sqs", "rusoto-sqs"],
  }, "aws"),
  dep("aws-sns", "AWS SNS", "queue", {
    npm: ["@aws-sdk/client-sns"],
    cargo: ["aws-sdk-sns"],
  }, "aws"),
  dep("aws-ses", "AWS SES", "cloud", {
    npm: ["@aws-sdk/client-ses", "@aws-sdk/client-sesv2"],
    cargo: ["aws-sdk-ses", "aws-sdk-sesv2"],
  }, "aws"),
  dep("aws-lambda", "AWS Lambda", "cloud", {
    npm: ["@aws-sdk/client-lambda"],
    cargo: ["aws-sdk-lambda", "lambda-runtime"],
  }, "aws"),
  dep("aws-bedrock", "AWS Bedrock", "cloud", {
    npm: ["@aws-sdk/client-bedrock", "@aws-sdk/client-bedrock-runtime", "@anthropic-ai/bedrock-sdk"],
    cargo: ["aws-sdk-bedrock", "aws-sdk-bedrockruntime"],
  }, "aws"),
  dep("aws-secrets-manager", "AWS Secrets Manager", "cloud", {
    npm: ["@aws-sdk/client-secrets-manager"],
    cargo: ["aws-sdk-secretsmanager"],
  }, "aws"),
  dep("aws-cognito", "AWS Cognito", "cloud", {
    npm: ["@aws-sdk/client-cognito-identity-provider", "amazon-cognito-identity-js"],
  }, "aws"),

  // Google
  dep("gcp", "Google Cloud", "cloud", {
    npm: ["@google-cloud/*"],
    pypi: ["google-cloud-*"],
    python: ["google.cloud"],
  }),
  dep("gcp-storage", "Google Cloud Storage", "cloud", {
    npm: ["@google-cloud/storage"],
    pypi: ["google-cloud-storage", "gcsfs"],
    python: ["google.cloud.storage", "gcsfs"],
  }, "gcp"),
  dep("gcp-pubsub", "Google Cloud Pub/Sub", "queue", {
    npm: ["@google-cloud/pubsub"],
    pypi: ["google-cloud-pubsub"],
    python: ["google.cloud.pubsub", "google.cloud.pubsub_v1"],
  }, "gcp"),
  dep("gcp-bigquery", "Google BigQuery", "database", {
    npm: ["@google-cloud/bigquery"],
    pypi: ["google-cloud-bigquery"],
    python: ["google.cloud.bigquery"],
  }, "gcp"),
  dep("gcp-firestore", "Google Cloud Firestore", "database", {
    npm: ["@google-cloud/firestore"],
    pypi: ["google-cloud-firestore"],
    python: ["google.cloud.firestore", "google.cloud.firestore_v1"],
  }, "gcp"),
  dep("gcp-vertex-ai", "Google Vertex AI", "cloud", {
    npm: ["@google-cloud/vertexai", "@google-cloud/aiplatform"],
    pypi: ["google-cloud-aiplatform"],
    python: ["vertexai", "google.cloud.aiplatform"],
  }, "gcp"),
  dep("google-gemini", "Google Gemini API", "service", {
    npm: ["@google/generative-ai", "@google/genai"],
    pypi: ["google-generativeai", "google-genai"],
    python: ["google.generativeai", "google.genai"],
  }),
  dep("google-apis", "Google APIs", "service", {
    npm: ["googleapis", "google-auth-library"],
    pypi: ["google-api-python-client", "google-auth"],
    python: ["googleapiclient", "google.oauth2", "google.auth"],
  }),
  dep("google-maps", "Google Maps", "service", {
    npm: ["@googlemaps/*", "@react-google-maps/api"],
    pypi: ["googlemaps"],
    python: ["googlemaps"],
  }),
  dep("firebase", "Firebase", "cloud", {
    npm: ["firebase", "firebase-admin", "firebase-functions"],
    pypi: ["firebase-admin"],
    python: ["firebase_admin"],
  }),

  // Azure
  dep("azure", "Azure", "cloud", {
    npm: ["@azure/*"],
    pypi: ["azure-*"],
    python: ["azure"],
  }),
  dep("azure-blob-storage", "Azure Blob Storage", "cloud", {
    npm: ["@azure/storage-blob"],
    pypi: ["azure-storage-blob"],
    python: ["azure.storage.blob"],
  }, "azure"),
  dep("azure-service-bus", "Azure Service Bus", "queue", {
    npm: ["@azure/service-bus"],
    pypi: ["azure-servicebus"],
    python: ["azure.servicebus"],
  }, "azure"),
  dep("azure-cosmos-db", "Azure Cosmos DB", "database", {
    npm: ["@azure/cosmos"],
    pypi: ["azure-cosmos"],
    python: ["azure.cosmos"],
  }, "azure"),
  dep("azure-openai", "Azure OpenAI", "cloud", { npm: ["@azure/openai"] }, "azure"),

  // Other platforms
  dep("vercel", "Vercel", "cloud", {
    npm: [
      "@vercel/blob",
      "@vercel/kv",
      "@vercel/postgres",
      "@vercel/edge-config",
      "@vercel/analytics",
      "@vercel/speed-insights",
    ],
  }),
  dep("cloudflare", "Cloudflare", "cloud", {
    npm: ["cloudflare", "@cloudflare/workers-types", "@cloudflare/ai"],
    pypi: ["cloudflare"],
    python: ["cloudflare"],
  }),
  dep("supabase", "Supabase", "cloud", {
    npm: ["@supabase/*"],
    pypi: ["supabase"],
    python: ["supabase"],
  }),

  // Databases and stores
  dep("postgresql", "PostgreSQL", "database", {
    npm: ["pg", "pg-pool", "pg-promise", "postgres"],
    pypi: ["psycopg", "psycopg2", "psycopg2-binary", "asyncpg", "pg8000"],
    python: ["psycopg", "psycopg2", "asyncpg", "pg8000"],
    cargo: ["postgres", "tokio-postgres", "deadpool-postgres"],
  }),
  dep("neon", "Neon", "database", { npm: ["@neondatabase/serverless"] }),
  dep("planetscale", "PlanetScale", "database", { npm: ["@planetscale/database"] }),
  dep("mysql", "MySQL", "database", {
    npm: ["mysql", "mysql2"],
    pypi: ["mysqlclient", "pymysql", "mysql-connector-python", "aiomysql"],
    python: ["MySQLdb", "pymysql", "mysql.connector", "aiomysql"],
    cargo: ["mysql", "mysql-async"],
  }),
  dep("sqlite", "SQLite", "database", {
    npm: ["sqlite", "sqlite3", "better-sqlite3"],
    pypi: ["aiosqlite"],
    python: ["sqlite3", "aiosqlite"],
    cargo: ["rusqlite"],
  }),
  dep("mongodb", "MongoDB", "database", {
    npm: ["mongodb", "mongoose"],
    pypi: ["pymongo", "motor", "mongoengine"],
    python: ["pymongo", "motor", "mongoengine"],
    cargo: ["mongodb"],
  }),
  dep("redis", "Redis", "database", {
    npm: ["redis", "ioredis", "@redis/client"],
    pypi: ["redis", "aioredis"],
    python: ["redis", "aioredis"],
    cargo: ["redis"],
  }),
  dep("upstash", "Upstash", "database", { npm: ["@upstash/*"] }),
  dep("memcached", "Memcached", "database", {
    npm: ["memcached", "memjs"],
    pypi: ["pymemcache"],
    python: ["pymemcache"],
  }),
  dep("elasticsearch", "Elasticsearch", "database", {
    npm: ["@elastic/elasticsearch"],
    pypi: ["elasticsearch"],
    python: ["elasticsearch"],
    cargo: ["elasticsearch"],
  }),
  dep("opensearch", "OpenSearch", "database", {
    npm: ["@opensearch-project/opensearch"],
    pypi: ["opensearch-py"],
    python: ["opensearchpy"],
  }),
  dep("clickhouse", "ClickHouse", "database", {
    npm: ["@clickhouse/client"],
    pypi: ["clickhouse-connect", "clickhouse-driver"],
    python: ["clickhouse_connect", "clickhouse_driver"],
    cargo: ["clickhouse"],
  }),
  dep("snowflake", "Snowflake", "database", {
    npm: ["snowflake-sdk"],
    pypi: ["snowflake-connector-python"],
    python: ["snowflake.connector"],
  }),
  dep("cassandra", "Cassandra", "database", {
    npm: ["cassandra-driver"],
    pypi: ["cassandra-driver"],
    python: ["cassandra"],
  }),
  dep("neo4j", "Neo4j", "database", {
    npm: ["neo4j-driver"],
    pypi: ["neo4j"],
    python: ["neo4j"],
  }),
  dep("duckdb", "DuckDB", "database", {
    npm: ["duckdb"],
    pypi: ["duckdb"],
    python: ["duckdb"],
    cargo: ["duckdb"],
  }),
  dep("pinecone", "Pinecone", "database", {
    npm: ["@pinecone-database/pinecone"],
    pypi: ["pinecone", "pinecone-client"],
    python: ["pinecone"],
  }),
  dep("qdrant", "Qdrant", "database", {
    npm: ["@qdrant/js-client-rest"],
    pypi: ["qdrant-client"],
    python: ["qdrant_client"],
    cargo: ["qdrant-client"],
  }),
  dep("chroma", "Chroma", "database", {
    npm: ["chromadb"],
    pypi: ["chromadb"],
    python: ["chromadb"],
  }),

  // Queues and brokers
  dep("kafka", "Kafka", "queue", {
    npm: ["kafkajs", "node-rdkafka", "@confluentinc/kafka-javascript"],
    pypi: ["kafka-python", "confluent-kafka", "aiokafka"],
    python: ["kafka", "confluent_kafka", "aiokafka"],
    cargo: ["rdkafka"],
  }),
  dep("rabbitmq", "RabbitMQ", "queue", {
    npm: ["amqplib", "amqp-connection-manager"],
    pypi: ["pika", "aio-pika"],
    python: ["pika", "aio_pika"],
    cargo: ["lapin"],
  }),
  dep("nats", "NATS", "queue", {
    npm: ["nats"],
    pypi: ["nats-py"],
    python: ["nats"],
    cargo: ["nats", "async-nats"],
  }),
  dep("mqtt", "MQTT broker", "queue", {
    npm: ["mqtt"],
    pypi: ["paho-mqtt"],
    python: ["paho.mqtt"],
    cargo: ["rumqttc"],
  }),
  dep("temporal", "Temporal", "service", {
    npm: ["@temporalio/*"],
    pypi: ["temporalio"],
    python: ["temporalio"],
  }),

  // Payments
  dep("stripe", "Stripe", "service", {
    npm: ["stripe", "@stripe/*"],
    pypi: ["stripe"],
    python: ["stripe"],
    cargo: ["async-stripe"],
  }),
  dep("paypal", "PayPal", "service", {
    npm: ["@paypal/*", "paypal-rest-sdk"],
    pypi: ["paypalrestsdk"],
    python: ["paypalrestsdk"],
  }),
  dep("plaid", "Plaid", "service", {
    npm: ["plaid", "react-plaid-link"],
    pypi: ["plaid-python"],
    python: ["plaid"],
  }),
  dep("shopify", "Shopify", "service", {
    npm: ["@shopify/shopify-api", "@shopify/admin-api-client", "@shopify/storefront-api-client"],
    pypi: ["shopifyapi"],
    python: ["shopify"],
  }),

  // Messaging and email
  dep("twilio", "Twilio", "service", {
    npm: ["twilio"],
    pypi: ["twilio"],
    python: ["twilio"],
  }),
  dep("sendgrid", "SendGrid", "service", {
    npm: ["@sendgrid/*"],
    pypi: ["sendgrid"],
    python: ["sendgrid"],
  }),
  dep("mailgun", "Mailgun", "service", { npm: ["mailgun.js", "mailgun-js"] }),
  dep("resend", "Resend", "service", {
    npm: ["resend"],
    pypi: ["resend"],
    python: ["resend"],
  }),
  dep("postmark", "Postmark", "service", { npm: ["postmark"] }),
  dep("slack", "Slack", "service", {
    npm: ["@slack/*"],
    pypi: ["slack-sdk", "slack-bolt"],
    python: ["slack_sdk", "slack_bolt"],
  }),
  dep("discord", "Discord", "service", {
    npm: ["discord.js"],
    pypi: ["discord-py"],
    python: ["discord"],
  }),
  dep("telegram", "Telegram", "service", {
    npm: ["telegraf", "node-telegram-bot-api"],
    pypi: ["python-telegram-bot"],
    python: ["telegram"],
  }),
  dep("pusher", "Pusher", "service", { npm: ["pusher", "pusher-js"] }),

  // Model providers
  dep("openai", "OpenAI", "service", {
    npm: ["openai"],
    pypi: ["openai"],
    python: ["openai"],
    cargo: ["async-openai"],
  }),
  dep("anthropic", "Anthropic", "service", {
    npm: ["@anthropic-ai/sdk", "@anthropic-ai/claude-agent-sdk"],
    pypi: ["anthropic"],
    python: ["anthropic"],
  }),
  dep("cohere", "Cohere", "service", {
    npm: ["cohere-ai"],
    pypi: ["cohere"],
    python: ["cohere"],
  }),
  dep("mistral", "Mistral", "service", {
    npm: ["@mistralai/mistralai"],
    pypi: ["mistralai"],
    python: ["mistralai"],
  }),
  dep("hugging-face", "Hugging Face", "service", {
    npm: ["@huggingface/inference", "@huggingface/hub"],
    pypi: ["huggingface-hub"],
    python: ["huggingface_hub"],
  }),
  dep("replicate", "Replicate", "service", {
    npm: ["replicate"],
    pypi: ["replicate"],
    python: ["replicate"],
  }),

  // Identity
  dep("auth0", "Auth0", "service", {
    npm: ["auth0", "@auth0/*"],
    pypi: ["auth0-python"],
    python: ["auth0"],
  }),
  dep("clerk", "Clerk", "service", { npm: ["@clerk/*"] }),
  dep("okta", "Okta", "service", {
    npm: ["@okta/*"],
    pypi: ["okta"],
    python: ["okta"],
  }),

  // Observability and product analytics
  dep("sentry", "Sentry", "service", {
    npm: ["@sentry/*"],
    pypi: ["sentry-sdk"],
    python: ["sentry_sdk"],
    cargo: ["sentry"],
  }),
  dep("datadog", "Datadog", "service", {
    npm: ["dd-trace", "datadog-metrics", "@datadog/*"],
    pypi: ["ddtrace", "datadog"],
    python: ["ddtrace", "datadog"],
  }),
  dep("new-relic", "New Relic", "service", {
    npm: ["newrelic"],
    pypi: ["newrelic"],
    python: ["newrelic"],
  }),
  dep("prometheus", "Prometheus", "service", {
    npm: ["prom-client"],
    pypi: ["prometheus-client"],
    python: ["prometheus_client"],
    cargo: ["prometheus"],
  }),
  dep("posthog", "PostHog", "service", {
    npm: ["posthog-js", "posthog-node"],
    pypi: ["posthog"],
    python: ["posthog"],
  }),
  dep("mixpanel", "Mixpanel", "service", {
    npm: ["mixpanel", "mixpanel-browser"],
    pypi: ["mixpanel"],
    python: ["mixpanel"],
  }),
  dep("amplitude", "Amplitude", "service", { npm: ["@amplitude/*"] }),
  dep("segment", "Segment", "service", {
    npm: ["@segment/*", "analytics-node"],
    pypi: ["segment-analytics-python"],
    python: ["segment.analytics"],
  }),
  dep("launchdarkly", "LaunchDarkly", "service", {
    npm: ["@launchdarkly/*", "launchdarkly-node-server-sdk", "launchdarkly-js-client-sdk"],
    pypi: ["launchdarkly-server-sdk"],
    python: ["ldclient"],
  }),

  // Work tools and content
  dep("github", "GitHub", "service", {
    npm: ["octokit", "@octokit/*", "@actions/github"],
    pypi: ["pygithub"],
    python: ["github"],
    cargo: ["octocrab"],
  }),
  dep("gitlab", "GitLab", "service", {
    npm: ["@gitbeaker/*"],
    pypi: ["python-gitlab"],
    python: ["gitlab"],
  }),
  dep("linear", "Linear", "service", { npm: ["@linear/sdk"] }),
  dep("jira", "Jira", "service", {
    npm: ["jira.js", "jira-client"],
    pypi: ["jira", "atlassian-python-api"],
    python: ["jira", "atlassian"],
  }),
  dep("notion", "Notion", "service", {
    npm: ["@notionhq/client"],
    pypi: ["notion-client"],
    python: ["notion_client"],
  }),
  dep("airtable", "Airtable", "service", {
    npm: ["airtable"],
    pypi: ["pyairtable"],
    python: ["pyairtable"],
  }),
  dep("hubspot", "HubSpot", "service", {
    npm: ["@hubspot/api-client"],
    pypi: ["hubspot-api-client"],
    python: ["hubspot"],
  }),
  dep("salesforce", "Salesforce", "service", {
    npm: ["jsforce"],
    pypi: ["simple-salesforce"],
    python: ["simple_salesforce"],
  }),
  dep("intercom", "Intercom", "service", { npm: ["intercom-client"] }),
  dep("algolia", "Algolia", "service", {
    npm: ["algoliasearch", "@algolia/*", "react-instantsearch"],
    pypi: ["algoliasearch"],
    python: ["algoliasearch"],
  }),
  dep("contentful", "Contentful", "service", { npm: ["contentful", "contentful-management"] }),
  dep("sanity", "Sanity", "service", { npm: ["@sanity/client", "next-sanity"] }),
  dep("cloudinary", "Cloudinary", "service", {
    npm: ["cloudinary"],
    pypi: ["cloudinary"],
    python: ["cloudinary"],
  }),
  dep("mapbox", "Mapbox", "service", { npm: ["mapbox-gl", "@mapbox/*"] }),
];

/**
 * The spelling a name is compared in. PyPI names are case-insensitive with
 * `-`, `_` and `.` interchangeable (PEP 503); Cargo treats `-` and `_` alike.
 * npm names are already canonical, and Python module paths are case-sensitive.
 */
export function normalizePackageName(ecosystem: Ecosystem, name: string): string {
  if (ecosystem === "pypi") return name.toLowerCase().replace(/[-_.]+/g, "-");
  if (ecosystem === "cargo") return name.toLowerCase().replace(/_/g, "-");
  return name;
}

type Index = { exact: Map<string, KnownDependency>; prefixes: [string, KnownDependency][] };

function buildIndex(ecosystem: Ecosystem): Index {
  const exact = new Map<string, KnownDependency>();
  const prefixes: [string, KnownDependency][] = [];
  for (const known of KNOWN_DEPENDENCIES) {
    for (const pattern of known.match[ecosystem] ?? []) {
      if (pattern.endsWith("*")) {
        prefixes.push([normalizePackageName(ecosystem, pattern.slice(0, -1)), known]);
      } else {
        exact.set(normalizePackageName(ecosystem, pattern), known);
      }
    }
  }
  prefixes.sort(([a], [b]) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  return { exact, prefixes };
}

const INDEX: Record<Ecosystem, Index> = {
  npm: buildIndex("npm"),
  pypi: buildIndex("pypi"),
  python: buildIndex("python"),
  cargo: buildIndex("cargo"),
};

function identityOf({ id, name, kind, vendor }: KnownDependency): DependencyIdentity {
  return { id, name, kind, ...(vendor === undefined ? {} : { vendor }) };
}

/**
 * The external dependency a package name is evidence of, or null when the
 * table does not list it. A Python module matches on its longest listed dotted
 * prefix, so `google.cloud.storage.blob` is Google Cloud Storage and
 * `google.cloud.tasks` is only Google Cloud.
 */
export function identifyPackage(ecosystem: Ecosystem, name: string): DependencyIdentity | null {
  const index = INDEX[ecosystem];
  const normalized = normalizePackageName(ecosystem, name);
  if (ecosystem === "python") {
    const segments = normalized.split(".");
    for (let length = segments.length; length > 0; length--) {
      const known = index.exact.get(segments.slice(0, length).join("."));
      if (known) return identityOf(known);
    }
    return null;
  }
  const exact = index.exact.get(normalized);
  if (exact) return identityOf(exact);
  const prefixed = index.prefixes.find(([prefix]) => normalized.startsWith(prefix));
  return prefixed ? identityOf(prefixed[1]) : null;
}

/** The generic identity a product belongs to, for any identity the table lists. */
export function vendorOf(id: string): string | undefined {
  return KNOWN_DEPENDENCIES.find((known) => known.id === id)?.vendor;
}
