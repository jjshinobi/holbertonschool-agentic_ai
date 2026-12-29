-- Synthetic orders for trying out and testing (spec W14).
-- Rollback: DELETE FROM orders WHERE order_id IN ('order-1001', 'order-1002', 'order-1003', 'order-1004');
INSERT INTO orders (order_id, transaction_id, status) VALUES
  ('order-1001', 'tx-1', 'Awaiting payment'),
  ('order-1002', 'tx-2', 'Paid'),
  ('order-1003', 'tx-3', 'Paid'),
  ('order-1004', 'tx-4', 'Awaiting payment');
