import { admin } from '../src/config/firebase';
import { authenticate } from '../src/middleware/auth';

function run(error: unknown) {
  jest.spyOn(admin, 'auth').mockReturnValue({
    verifyIdToken: jest.fn().mockRejectedValue(error),
  } as unknown as ReturnType<typeof admin.auth>);
  const req: any = { headers: { authorization: 'Bearer real-looking-token' } };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  return authenticate(req, res, next).then(() => ({ res, next }));
}

describe('authenticate — ended sessions', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['auth/id-token-revoked', 'auth/user-disabled', 'auth/user-not-found'])(
    'returns SESSION_REVOKED for %s',
    async (code) => {
      const { res, next } = await run(Object.assign(new Error('x'), { code }));
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'SESSION_REVOKED' }));
    }
  );

  it('keeps INVALID_ID_TOKEN for other verification failures', async () => {
    const { res } = await run(Object.assign(new Error('Firebase ID token has expired.'), { code: 'auth/id-token-expired' }));
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'INVALID_ID_TOKEN' }));
  });
});
