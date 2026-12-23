// "Starting…", or why Alpha could not start. The shell puts the reason in the address's fragment
// (src-tauri/src/window.rs), and it is only ever shown as text.
const WORDS = {
	en: {
		starting: 'Starting Alpha… The first time takes a little longer.',
		open: 'Alpha is already open in another window.',
		keychain: 'Alpha could not read its key from your keychain. Unlock your keychain, then open Alpha again. Your chats are safe.',
		failed: 'Alpha could not start. Close this window and open it again. Your chats are still on this computer. If it happens again, send these details to whoever helps you with Alpha:'
	},
	de: {
		starting: 'Alpha wird gestartet… Beim ersten Mal dauert es etwas länger.',
		open: 'Alpha ist bereits in einem anderen Fenster geöffnet.',
		keychain: 'Alpha konnte seinen Schlüssel nicht aus dem Schlüsselbund lesen. Entsperre den Schlüsselbund und öffne Alpha erneut. Deine Chats sind sicher.',
		failed: 'Alpha konnte nicht gestartet werden. Schließe dieses Fenster und öffne Alpha erneut. Deine Chats sind weiterhin auf diesem Computer. Falls es wieder passiert, schicke diese Angaben an die Person, die dir mit Alpha hilft:'
	},
	es: {
		starting: 'Iniciando Alpha… La primera vez tarda un poco más.',
		open: 'Alpha ya está abierto en otra ventana.',
		keychain: 'Alpha no pudo leer su clave del llavero. Desbloquea el llavero y vuelve a abrir Alpha. Tus chats están a salvo.',
		failed: 'Alpha no pudo iniciarse. Cierra esta ventana y vuelve a abrirla. Tus chats siguen en este ordenador. Si vuelve a ocurrir, envía estos detalles a quien te ayude con Alpha:'
	},
	fr: {
		starting: 'Démarrage d’Alpha… La première fois prend un peu plus de temps.',
		open: 'Alpha est déjà ouvert dans une autre fenêtre.',
		keychain: 'Alpha n’a pas pu lire sa clé dans le trousseau. Déverrouillez le trousseau, puis rouvrez Alpha. Vos discussions sont intactes.',
		failed: 'Alpha n’a pas pu démarrer. Fermez cette fenêtre et rouvrez-la. Vos discussions sont toujours sur cet ordinateur. Si cela se reproduit, envoyez ces détails à la personne qui vous aide avec Alpha :'
	}
};

const language = navigator.language.slice(0, 2);
const words = WORDS[language] ?? WORDS.en;
document.documentElement.lang = WORDS[language] ? language : 'en';

function show() {
	const { problem, detail } = location.hash ? JSON.parse(decodeURIComponent(location.hash.slice(1))) : {};
	document.getElementById('words').textContent = words[problem ?? 'starting'];
	const box = document.getElementById('detail');
	box.textContent = detail ?? '';
	box.hidden = !detail;
}
addEventListener('hashchange', show);
show();
