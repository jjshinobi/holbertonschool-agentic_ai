-- Migration 1: the orders the Worker updates (spec S8, BR12). PostgreSQL runs the files in this folder, in
-- order, when it creates an empty database.
-- Rollback: DROP TABLE orders;  (loses every order)
CREATE TABLE orders (
  order_id       varchar(50) PRIMARY KEY,
  -- One less than the 100 characters the webhook keeps, so an ID that was cut never matches an order.
  transaction_id varchar(99) NOT NULL UNIQUE,
  status         varchar(20) NOT NULL DEFAULT 'Awaiting payment'
                 CHECK (status IN ('Awaiting payment', 'Paid', 'Refunded'))
);
