/**
 * One OS process of the "separate processes" test. Protocol with the parent test:
 *   worker → "READY"   (database pool opened)
 *   parent → "GO\n"    (written to every worker at the same moment)
 *   worker → "RESULT {ok, outcome, t0, t1}"   (t0/t1 = when its send started / finished)
 * The parent uses t0/t1 to prove the sends really overlapped.
 */
import { confirmationInput, makeServiceOn } from './pg-service';

function waitForGo() {
  return new Promise<void>((resolve) => {
    process.stdin.setEncoding('utf8');
    let buffer = '';
    process.stdin.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.includes('GO')) resolve();
    });
  });
}

async function main() {
  const url = process.env.WA_WORKER_PG_URL as string;
  const interviewId = process.env.WA_WORKER_INTERVIEW as string;
  const { service, close } = makeServiceOn(url, { metaDelayMs: 400 });
  // Open the pool first so the race is the claim itself, not connection setup.
  await (service as any).prisma.whatsAppMessage.findFirst({ where: { id: '00000000-0000-4000-8000-000000000000' } });
  process.stdout.write('READY\n');
  await waitForGo();
  const t0 = Date.now();
  const result = await service.sendInterviewConfirmation(confirmationInput(interviewId));
  const t1 = Date.now();
  process.stdout.write(`RESULT ${JSON.stringify({ ok: result.ok, outcome: (result as any).outcome, t0, t1 })}\n`);
  await close();
  process.exit(0);
}

main().catch((err) => {
  process.stderr.write(`worker failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
