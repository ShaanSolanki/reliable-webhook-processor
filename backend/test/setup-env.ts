// Point everything that reads config at the test database before any module loads it.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/webhooks_test';
