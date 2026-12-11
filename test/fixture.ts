import type { Action } from '@koreshield/approvalkit';

export const action = {
  tenant: 'synthetic-shop', actor: 'refund-agent', tool: 'refund.issue:v1',
  arguments: { amountMinor: 2500, currency: 'NGN', recipient: 'synthetic-customer', orderId: 'order-001' },
} satisfies Action;
