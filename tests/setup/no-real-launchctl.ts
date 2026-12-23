/**
 * No test may reach the real launchctl of the machine it runs on.
 *
 * A green deploy runs scripts/install-watchdog-cc.sh, which loads
 * com.blackceo.watchdog-cc into gui/<uid>. launchd goes by user id, so a
 * throwaway HOME does not isolate it: the deploy tests replaced the live job of
 * the Mac they ran on. Two layers, because a test builds its own environment
 * and either one alone can be dropped:
 *
 *   1. WATCHDOG_INSTALL_NO_LAUNCHCTL=1: the installer skips every launchctl
 *      call and prints it. Survives any PATH the test or the deploy builds.
 *   2. tests/setup/bin/launchctl first on PATH: a refusing stand-in for every
 *      other caller. Survives an environment built from scratch around PATH.
 *
 * Loaded by `npm run test:unit`, by every vitest and playwright config, and by
 * each test that names one of those scripts, so one file run by hand is covered
 * too. The shell twin is no-real-launchctl.sh. A test that needs to see the
 * calls puts its own fake in front and unsets the variable
 * (install-watchdog-cc.test.sh). tests/unit/launchd-isolation-guard.test.ts
 * fails when a file forgets this import.
 */
import path from 'node:path';

const bin = path.join(__dirname, 'bin');

process.env.WATCHDOG_INSTALL_NO_LAUNCHCTL = '1';
if (!process.env.PATH?.startsWith(`${bin}:`)) process.env.PATH = `${bin}:${process.env.PATH ?? ''}`;
