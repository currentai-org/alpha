import { main } from './pullCli';

// `| head` closes the pipe early; that is not a failure.
process.stdout.on('error', () => process.exit());

// run.sh starts this from web/, and passes the caller's directory so relative paths mean what they typed.
process.exitCode = await main(process.argv.slice(2), {
	cwd: process.env.INIT_CWD ?? process.cwd(),
	print: (line) => process.stdout.write(`${line}\n`)
});
