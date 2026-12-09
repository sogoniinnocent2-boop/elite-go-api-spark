import { Router } from 'express';
import { authenticate } from '../middleware/auth';
import { requireDriver } from '../middleware/roles';
import { requireRole } from '../middleware/authorization';
import {
  getBalance,
  getTransactionHistory,
  withdrawFunds,
  getPayoutDestination,
  putBankPayoutDestination,
  deletePayoutDestination,
  getStatements,
  generateOnDemandStatement,
  getStatementPDF,
  emailStatement,
  getAdminFinancialSummary,
  listAdminCompanyTripFinancials,
  getCommissionRules,
  createCommissionRule,
  getReconciliation,
  retryFinancialEvents,
  confirmSettlement,
  listAdminWithdrawals,
  reviewAdminWithdrawal,
  requestAdminTripRefund,
  confirmAdminTripRefund,
  listAdminTripRefunds,
  listStuckTrips,
  listAdminPaymentDisputes,
  createAdminPaymentDispute,
  patchAdminPaymentDispute,
} from '../controllers/financialController';
import { getPaymentProviderReadiness } from '../controllers/paymentWebhookController';
import * as paymentCentre from '../controllers/paymentCentreController';

const router = Router();
const asDriver = requireDriver();
const financeAdmin = requireRole(['SUPER_ADMIN', 'FOUNDER']);

router.get('/balance', authenticate, asDriver, getBalance);
router.get('/history', authenticate, asDriver, getTransactionHistory);
router.get('/payout-destination', authenticate, asDriver, getPayoutDestination);
router.put('/payout-destination/bank', authenticate, asDriver, putBankPayoutDestination);
router.delete('/payout-destination', authenticate, asDriver, deletePayoutDestination);
router.post('/withdraw', authenticate, asDriver, withdrawFunds);
router.get('/statements', authenticate, asDriver, getStatements);
router.post('/statements/generate', authenticate, asDriver, generateOnDemandStatement);
router.get('/statements/:id/pdf', authenticate, asDriver, getStatementPDF);
router.post('/statements/:id/email', authenticate, asDriver, emailStatement);

/** Founder-only Card/PayShap readiness — sandbox vs live honesty, no secrets. */
router.get('/admin/payment-providers', authenticate, financeAdmin, getPaymentProviderReadiness);
router.get('/admin/summary', authenticate, financeAdmin, getAdminFinancialSummary);
router.get('/admin/trip-financials', authenticate, financeAdmin, listAdminCompanyTripFinancials);
router.get('/admin/commission-rules', authenticate, financeAdmin, getCommissionRules);
router.post('/admin/commission-rules', authenticate, financeAdmin, createCommissionRule);
router.get('/admin/reconciliation', authenticate, financeAdmin, getReconciliation);
router.post('/admin/reconciliation/retry', authenticate, financeAdmin, retryFinancialEvents);
router.post('/admin/settlements/confirm', authenticate, financeAdmin, confirmSettlement);
router.get('/admin/withdrawals', authenticate, financeAdmin, listAdminWithdrawals);
router.post('/admin/withdrawals/:id/review', authenticate, financeAdmin, reviewAdminWithdrawal);
router.get('/admin/stuck-trips', authenticate, financeAdmin, listStuckTrips);
router.get('/admin/refunds', authenticate, financeAdmin, listAdminTripRefunds);
router.post('/admin/refunds', authenticate, financeAdmin, requestAdminTripRefund);
router.post('/admin/refunds/:id/confirm', authenticate, financeAdmin, confirmAdminTripRefund);
router.get('/admin/payment-disputes', authenticate, financeAdmin, listAdminPaymentDisputes);
router.post('/admin/payment-disputes', authenticate, financeAdmin, createAdminPaymentDispute);
router.patch('/admin/payment-disputes/:id', authenticate, financeAdmin, patchAdminPaymentDispute);

// M22.11 Payment Centre — read-only ledgers plus the audited Elite Pay wallet adjustment.
router.get('/admin/payment-centre/summary', authenticate, financeAdmin, paymentCentre.getSummary);
router.get('/admin/payment-centre/payments', authenticate, financeAdmin, paymentCentre.getPayments);
router.get('/admin/payment-centre/payments/:tripId', authenticate, financeAdmin, paymentCentre.getPayment);
router.get('/admin/payment-centre/reconciliation', authenticate, financeAdmin, paymentCentre.getReconciliation);
router.get('/admin/payment-centre/wallets', authenticate, financeAdmin, paymentCentre.getWallets);
router.get('/admin/payment-centre/wallets/:uid', authenticate, financeAdmin, paymentCentre.getWallet);
router.post('/admin/payment-centre/wallets/:uid/adjustments', authenticate, financeAdmin, paymentCentre.postWalletAdjustment);

export default router;
