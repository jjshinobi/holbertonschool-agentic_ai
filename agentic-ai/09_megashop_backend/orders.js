// The order database (S8).
import pg from 'pg';

// Together the 5 seconds of BR13.
const CONNECT_TIMEOUT_MS = 2_000;
const QUERY_TIMEOUT_MS = 3_000;

// Connects when first used, so the Worker starts without the database and survives its restarts.
export function connectOrders() {
  const { POSTGRES_HOST = '127.0.0.1', POSTGRES_PORT = '5432', POSTGRES_PASSWORD } = process.env;
  const pool = new pg.Pool({
    host: POSTGRES_HOST,
    port: Number(POSTGRES_PORT),
    user: 'megashop',
    database: 'megashop',
    password: POSTGRES_PASSWORD,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
    statement_timeout: QUERY_TIMEOUT_MS, // the server gives up too, so a late change cannot follow a retry
  });
  pool.on('error', () => {}); // an idle connection was lost; the next query opens another

  return {
    async find(transactionId) {
      const { rows } = await pool.query(
        'SELECT order_id AS "orderId", status FROM orders WHERE transaction_id = $1',
        [transactionId],
      );
      return rows[0];
    },
    // Changes the status only if it is still `from`, and then returns the order ID. One statement, so
    // nothing can change in between (AC9.9).
    async changeStatus(transactionId, from, to) {
      const { rows } = await pool.query(
        'UPDATE orders SET status = $3 WHERE transaction_id = $1 AND status = $2 RETURNING order_id AS "orderId"',
        [transactionId, from, to],
      );
      return rows[0]?.orderId;
    },
  };
}
