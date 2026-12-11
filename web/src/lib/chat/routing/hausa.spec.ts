import { describe, expect, it } from 'vitest';
import { localClassifier } from './localClassifier';
import { shownLanguage } from './router';

const read = async (text: string) => shownLanguage(await localClassifier(text));
const readAll = (texts: string[]) => Promise.all(texts.map(read));

// Everyday messages, some with the hooked letters Hausa keyboards write and most without.
const HAUSA = [
	'Yaya zan rage kuɗin wutar lantarki a gidana?',
	'Ina buƙatar shawara kan yadda zan fara noman tumatir.',
	'Menene bambanci tsakanin zazzabin cizon sauro da mura?',
	'Don Allah ki bayyana mini yadda bankin waya yake aiki.',
	'Wane lokaci ne ya fi dacewa a shuka gyaɗa?',
	'Ɗana yana da zazzabi, me ya kamata in yi?',
	'Rubuta mini gajeren labari game da kura da kurege.',
	'Akwai wata hanya mai sauƙi ta koyon Turanci?',
	'Ta yaya zan nemi fasfo a Najeriya?',
	'Mutane nawa ne suke zaune a Kaduna?',
	'Ina son sanin tarihin daular Sakkwato.',
	'Taimaka mini in tsara kasafin kuɗin wata guda.',
	'Shin za a yi ruwa gobe a Maiduguri?',
	'Me yasa sama take da launin shuɗi?'
];

// Languages that share words or sounds with Hausa, and the ones detection already reads well.
const NEIGHBOURS: [string, string[]][] = [
	['tgl', ['Paano magluto ng adobo para sa pamilya ko?', 'Ano ang kabisera ng Pilipinas?', 'May sakit ang ina ko, ano ang dapat kong gawin?']],
	['swh', ['Ina maana gani neno hili?', 'Naomba unieleze jinsi ya kupika wali wa nazi.', 'Mji mkuu wa Tanzania ni upi?']],
	['ind', ['Bagaimana cara memasak rendang untuk keluarga saya?']],
	['eus', ['Gure bulegoarekin harremanetan jar zaitezke astelehenetik ostiralera.', 'Gauza gutsi batzuk falta da, ostiralean bidaliko dizut.']],
	['yor', ['Báwo ni mo ṣe lè se ọbẹ̀ ẹ̀fọ́ rírò?', 'Jowo ran mi lowo lati ko leta si oluko mi.']],
	['eng', ['How do I make a vegetable stew?', 'Do you know Ina Garten and Tana French?']],
	['ron', ['Nu am mai fost niciodată la mare, ce îmi recomanzi?']],
	['tur', ['Türkiye’nin başkenti neresidir ve nüfusu kaçtır?']]
];

describe('Auto reads Hausa, which eld does not know', () => {
	it('reads at least 12 of 14 Hausa messages as Hausa, well enough to route on', async () => {
		const tags = await readAll(HAUSA);
		expect(tags.filter((t) => t === 'hau').length, tags.join(' ')).toBeGreaterThanOrEqual(12);
	});

	it.each(NEIGHBOURS)('never takes %s for Hausa', async (tag, texts) => {
		expect(await readAll(texts)).toEqual(texts.map(() => tag));
	});
});
