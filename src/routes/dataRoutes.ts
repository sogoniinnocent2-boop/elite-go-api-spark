import { Router, Request, Response, NextFunction } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate, AuthenticatedRequest } from '../middleware/auth';
import { GatewayError, gatewayCommit, gatewayGet, gatewayQuery } from '../gateway/dataPolicy';
import { openStream } from '../gateway/realtime';

const router = Router();

const dataLimiter = rateLimit({
  windowMs: 60_000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
  keyGenerator: ((req: Request) => `data:${(req as AuthenticatedRequest).uid || req.ip}`) as any,
  message: { error: 'Too many requests. Please slow down.', code: 'RATE_LIMITED' },
});

const handle =
  (fn: (req: AuthenticatedRequest, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    fn(req as AuthenticatedRequest, res).catch((err) => {
      if (err instanceof GatewayError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      next(err);
    });
  };

const optionalAuth = (req: Request, res: Response, next: NextFunction) =>
  req.headers.authorization ? authenticate(req as AuthenticatedRequest, res, next) : next();

router.post('/get', optionalAuth, dataLimiter, handle(async (req, res) => {
  res.json(await gatewayGet({ uid: req.uid || null }, req.body?.path));
}));

router.post('/query', authenticate, dataLimiter, handle(async (req, res) => {
  res.json(await gatewayQuery({ uid: req.uid! }, req.body));
}));

router.post('/commit', authenticate, dataLimiter, handle(async (req, res) => {
  res.json(await gatewayCommit({ uid: req.uid! }, req.body?.writes));
}));

router.get('/stream', authenticate, (req: AuthenticatedRequest, res) => {
  openStream(req.uid!, String((req.user as any)?.sid), res);
});

export default router;
