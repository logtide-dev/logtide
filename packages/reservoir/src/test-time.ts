/**
 * Time limits of the live tests on a slow or loaded server: a factor from the
 * environment, 1 when unset. It changes how long a case may take, nothing that
 * it checks.
 */
const factor = Number(process.env.RESERVOIR_TEST_TIME_FACTOR);

export const slow = (ms: number): number => ms * (factor >= 1 ? factor : 1);
