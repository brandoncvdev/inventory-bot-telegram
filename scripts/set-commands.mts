// One-time admin script: registers the bot's slash-command menu with Telegram
// via setMyCommands. Not part of the Worker request path — run manually after
// deploying the routing slice (see design D12).
//
// Usage:
//   TELEGRAM_BOT_TOKEN=xxxx npm run set-commands

import { ALIASES, DOMAINS, resolveAlias, type ActionId } from '../src/domains.ts';

const ACTION_LABELS: Record<ActionId, string> = {
	consultar: 'Consulta',
	editar: 'Edita',
	listar: 'Lista',
	crear: 'Crea',
};

interface BotCommand {
	command: string;
	description: string;
}

function buildCommands(): BotCommand[] {
	const commands: BotCommand[] = ALIASES.map((alias) => {
		const route = resolveAlias(alias)!;
		return {
			command: alias.slice(1),
			description: `${ACTION_LABELS[route.action]} ${route.domain.label.toLowerCase()}`,
		};
	});

	commands.push({ command: 'menu', description: 'Abrir el menú de selección de tipo de registro' });
	commands.push({ command: 'ayuda', description: 'Ver los comandos disponibles' });

	return commands;
}

async function main() {
	const token = process.env.TELEGRAM_BOT_TOKEN;
	if (!token) {
		console.error('TELEGRAM_BOT_TOKEN no está definido. Exporta la variable con el token real del bot antes de correr este script.');
		process.exit(1);
	}

	const commands = buildCommands();

	const res = await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ commands }),
	});

	const data = (await res.json()) as { ok: boolean; description?: string };
	if (!res.ok || !data.ok) {
		console.error('setMyCommands falló:', data.description ?? data);
		process.exit(1);
	}

	console.log(`Registrados ${commands.length} comandos en Telegram:`);
	for (const c of commands) {
		console.log(`  /${c.command} — ${c.description}`);
	}
}

main();
