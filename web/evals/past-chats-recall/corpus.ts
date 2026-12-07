/**
 * A synthetic chat history for one made-up person, and 30 recall questions over it.
 *
 * Every chat here was written for this eval; none comes from a real account. Dates are relative to
 * the day the eval runs, so "last Tuesday" names the same chat whenever it runs.
 *
 * The questions come in three kinds, ten each:
 * - late: the answer is a revision near the end of a long chat whose opening states an older value.
 * - dated: several chats on one topic disagree, and the question names which one by its date.
 * - spread: the answer needs a fact from each of two chats.
 *
 * Long chats are padded with on-topic turns, so a keyword search meets the topic's words in many
 * passages and has to rank the revision above them.
 */
import type { PastChat } from "$lib/chat/server/db/pastChats";

export type Kind = "late" | "dated" | "spread";

export interface RecallQuestion {
	id: string;
	kind: Kind;
	question: string;
	/** Every group must match the answer; a group matches when any one of its spellings appears. */
	gold: string[][];
	/** The chats that hold the answer. */
	goldChats: string[];
}

type Exchange = [user: string, assistant: string];

interface ChatSpec {
	id: string;
	title: string;
	daysAgo: number;
	exchanges: Exchange[];
}

const DAY = 86_400_000;

/** Days back from `today` to the most recent `weekday` (0 Sunday) strictly before it, plus `weeks` more weeks. */
function lastWeekday(today: Date, weekday: number, weeks = 0): number {
	const back = (today.getUTCDay() - weekday + 7) % 7 || 7;
	return back + 7 * weeks;
}

/** A long chat: the opening states `before`, exchange 16 of 18 revises it to `after`, and on-topic padding fills the rest. */
function longChat(id: string, title: string, daysAgo: number, before: Exchange, after: Exchange, padding: Exchange[]): ChatSpec {
	const exchanges: Exchange[] = [before];
	for (let i = 0; exchanges.length < 15; i++) exchanges.push(padding[i % padding.length]);
	exchanges.push(after);
	for (let i = 0; exchanges.length < 18; i++) exchanges.push(padding[(i + 3) % padding.length]);
	return { id, title, daysAgo, exchanges };
}

function lateChats(): ChatSpec[] {
	return [
		longChat(
			"late-kitchen",
			"Kitchen renovation planning",
			41,
			[
				"We're redoing the kitchen. I'm leaning towards white quartz for the countertop.",
				"White quartz is durable and easy to clean. It's on the pricier side, so get two or three quotes.",
			],
			[
				"Update on the countertop: the quartz quote came in way too high, so we're going with oak butcher block instead.",
				"Oak butcher block it is. Oil it before first use and every few months after, and keep standing water off it near the sink.",
			],
			[
				["How deep should the kitchen countertop overhang be for bar stools?", "About 25 to 30 cm of overhang gives knees room at a kitchen counter with stools."],
				["What height should the kitchen backsplash tiles go up to?", "Most people tile from the countertop to the underside of the wall cabinets, about 45 cm."],
				["Should the kitchen sink be undermount or drop-in with this countertop?", "Undermount looks cleaner and is easier to wipe; drop-in is cheaper and more forgiving to install."],
				["Which kitchen cabinet hinges close softly?", "Soft-close concealed hinges from Blum or Hettich are the usual choice for kitchen cabinets."],
				["How much clearance do I need between the kitchen island and the countertop run?", "Leave at least 100 cm, or 120 cm if two people cook at once."],
				["Is it worth putting outlets in the kitchen island?", "Yes, building code usually requires one, and it's handy for a mixer on the countertop."],
				["What lighting works under kitchen wall cabinets?", "LED strips under the cabinets light the countertop without glare; pick a warm 2700 to 3000 K."],
			]
		),
		longChat(
			"late-wedding",
			"Wedding guest list and venue",
			33,
			[
				"We're planning the wedding for around 80 guests. Can you help with the guest list spreadsheet?",
				"Sure. For 80 guests, set up columns for name, household, RSVP, meal choice and table number.",
			],
			[
				"RSVPs are in. The final guest count is 112, more than we planned.",
				"112 guests, then. Tell the venue and caterer this week, since most need final numbers three weeks out.",
			],
			[
				["How many guests per table usually works at a wedding?", "Round tables of 8 to 10 guests are typical at a wedding reception."],
				["When should wedding invitations go out?", "Six to eight weeks before the wedding, with RSVPs due a month before."],
				["How do I handle plus-ones on the guest list?", "Decide one rule, such as plus-ones only for couples, and apply it to every guest."],
				["What should the wedding guest list spreadsheet track for dietary needs?", "Add a column for allergies and one for vegetarian or vegan meals."],
				["Do kids count toward the guest count for the caterer?", "Usually yes, often at a reduced price; ask the caterer for their child rate."],
				["How early should we book the wedding photographer?", "Nine to twelve months before the wedding for popular dates."],
				["What's a polite way to word an adults-only wedding invitation?", "Address it to the adults by name, and add a line such as 'We love your little ones, but this celebration is adults only.'"],
			]
		),
		longChat(
			"late-marathon",
			"Marathon training plan",
			58,
			[
				"I want to run the autumn marathon. My target pace is 5:30 per km.",
				"A 5:30 per km pace means about 3 hours 52 minutes. Build to it with tempo runs at that pace.",
			],
			[
				"After the calf injury my physio says to back off. I've revised my target pace to 5:50 per km.",
				"5:50 per km is a sensible revision, about 4 hours 6 minutes. Keep easy runs truly easy while the calf heals.",
			],
			[
				["How long should my long run be in marathon training week 8?", "Around 26 to 28 km in week 8 of a typical 16-week marathon plan."],
				["What should I eat before a long training run?", "A carbohydrate breakfast two to three hours before, such as oats with banana."],
				["How many rest days a week in marathon training?", "One or two rest days, and at least one easy day after every hard session."],
				["Should I do strength training while training for a marathon?", "Yes, twice a week: squats, lunges, calf raises and core work."],
				["How do I pace the first half of the marathon?", "Run the first half a few seconds per km slower than target pace, then hold."],
				["What's a good taper before a marathon?", "Cut volume by about 40 to 60 percent over the last two to three weeks, keeping some pace work."],
				["How much water should I drink during a marathon training run?", "Roughly 400 to 800 ml an hour, more in heat, and practise with the race drink."],
			]
		),
		longChat(
			"late-car",
			"Buying a used car",
			70,
			[
				"I'm shopping for a used car and the Toyota Corolla looks like the best option.",
				"The Corolla is reliable and cheap to run. Check the service history and the hybrid battery's age if it's a hybrid.",
			],
			[
				"Done! In the end I bought the Mazda 3 hatchback, not the Corolla. It drove much better.",
				"Congratulations on the Mazda 3 hatchback. Book its first service with your own garage so you know where it stands.",
			],
			[
				["What should I check on a used car test drive?", "Listen for knocks over bumps, check the brakes pull straight, and test every gear."],
				["How many kilometres is too many for a used car?", "Condition matters more than the number; a well-serviced car at 150,000 km can beat a neglected one at 80,000."],
				["Should I get a used car inspected before buying?", "Yes, an independent pre-purchase inspection is worth the fee."],
				["How do I check a used car's history?", "Ask for the service book and run the plate or VIN through a history check."],
				["Is it better to buy a used car from a dealer or privately?", "A dealer costs more but gives some warranty; a private sale is cheaper with less recourse."],
				["What insurance group is a typical used hatchback?", "Most small hatchbacks fall in the lower to middle insurance groups."],
				["How do I negotiate the price of a used car?", "Know the market price, point out faults you found, and be ready to walk away."],
			]
		),
		longChat(
			"late-thesis",
			"Thesis chapter schedule",
			26,
			[
				"My advisor wants the methods chapter of my thesis by March 3.",
				"March 3 for the methods chapter. Work back from that: data description done a week before, a full draft two weeks before.",
			],
			[
				"Good news: my advisor moved the methods chapter deadline to April 14.",
				"April 14 gives you six more weeks. Use some of it for the pilot analysis you postponed.",
			],
			[
				["How long should a thesis methods chapter be?", "Usually 15 to 25 pages, depending on the field and how many studies it covers."],
				["How do I describe my sampling in the methods chapter?", "Say who was eligible, how they were recruited, and how many took part at each stage."],
				["Should the methods chapter include the ethics approval?", "Yes, name the approving board and the approval number."],
				["How do I keep my thesis references organised?", "Use Zotero or another reference manager from the start, and cite as you write."],
				["What tense is the methods chapter written in?", "Past tense for what you did, present tense for what tables and figures show."],
				["How do I stop procrastinating on my thesis?", "Set a small daily writing target, such as 300 words, and write before checking email."],
				["How detailed should the thesis analysis plan be?", "Detailed enough that another researcher could repeat the analysis from it."],
			]
		),
		longChat(
			"late-garden",
			"Vegetable garden for spring",
			90,
			[
				"For the vegetable garden this spring I'm planning to grow Roma tomatoes.",
				"Roma tomatoes are a good paste tomato. Start seeds indoors six to eight weeks before the last frost.",
			],
			[
				"Change of plan for the tomatoes: I'm planting San Marzano instead of Roma.",
				"San Marzano is a classic sauce tomato. Stake it well, since the plants get tall.",
			],
			[
				["How far apart should tomato plants go in the vegetable garden?", "About 45 to 60 cm apart, with rows 90 cm apart."],
				["What should I plant next to tomatoes in the garden?", "Basil, marigolds and carrots are good companions for tomatoes."],
				["How often should I water the vegetable garden?", "Deeply two or three times a week, more in heat, at the soil rather than the leaves."],
				["When do I harden off tomato seedlings?", "Over seven to ten days before transplanting, a few more hours outside each day."],
				["What compost should go in the vegetable beds?", "Two to five centimetres of well-rotted compost dug in before planting."],
				["How do I stop blossom end rot on tomatoes?", "Water evenly and keep the soil moist; it comes from uneven calcium uptake."],
				["Should I prune tomato suckers?", "On staked indeterminate tomatoes, yes; pinch the suckers when they are small."],
			]
		),
		longChat(
			"late-laptop",
			"New laptop for work",
			19,
			[
				"I need a new laptop for work, and 16GB of RAM should be enough.",
				"16GB of RAM handles office work, browsing and light photo editing well.",
			],
			[
				"I ended up ordering the laptop with 32GB of RAM, since I'll run a few virtual machines.",
				"32GB of RAM is right for virtual machines. Give each one a fixed amount so they don't starve the host.",
			],
			[
				["Is a 14-inch or 16-inch laptop better for work?", "A 14-inch laptop is easier to carry; a 16-inch is better if it rarely leaves the desk."],
				["How much SSD storage does a work laptop need?", "512GB is a comfortable minimum; 1TB if you keep large files locally."],
				["Does the laptop screen resolution matter for work?", "Yes, at 14 inches aim for at least 1920 by 1200, and higher for sharp text."],
				["Which laptop ports do I need for work?", "At least two USB-C with charging, one USB-A, and HDMI if you present often."],
				["How long should a work laptop battery last?", "Look for eight hours or more of real use, not the advertised figure."],
				["Should I buy the extended warranty on a laptop?", "Only if it covers accidental damage and you travel with it a lot."],
				["Is a laptop docking station worth it?", "Yes, if you connect a monitor, keyboard and network at one desk every day."],
			]
		),
		longChat(
			"late-lisbon",
			"Lisbon trip itinerary",
			48,
			[
				"For the Lisbon trip I'm thinking of staying at Hotel Avenida.",
				"Hotel Avenida is central, close to the metro. Check whether breakfast is included.",
			],
			[
				"I've booked the room: we're staying at Casa do Largo in Alfama, not Hotel Avenida.",
				"Casa do Largo in Alfama, lovely choice. The streets are steep, so pack light or take a taxi from the airport.",
			],
			[
				["What should I see on my first day in Lisbon?", "Walk Baixa and Chiado, then take tram 28 up to Alfama for the views."],
				["Is the Lisbon card worth it?", "If you'll ride transit and visit several museums in a day, yes."],
				["What's a good day trip from Lisbon?", "Sintra, for Pena Palace and the Moorish Castle; go early to beat the crowds."],
				["Where can I hear fado in Lisbon?", "Small tascas in Alfama and Mouraria have fado most evenings."],
				["How do I get from Lisbon airport to the centre?", "The metro red line connects in about 20 minutes, or a taxi takes 15 to 25."],
				["What should I eat in Lisbon?", "Pastel de nata, grilled sardines, bacalhau, and a bifana from a counter bar."],
				["Is Lisbon walkable?", "Yes, but it's hilly; use trams and the elevators to save your legs."],
			]
		),
		longChat(
			"late-kitten",
			"Adopting a kitten",
			64,
			[
				"We're adopting a kitten next week. We're thinking of calling her Mochi.",
				"Mochi is a sweet name for a kitten. Kitten-proof one room for her first few days.",
			],
			[
				"She's home! We changed our minds and named her Pimenta.",
				"Welcome home, Pimenta. Book her first vet check within a week.",
			],
			[
				["What does a kitten need on the first day home?", "A litter box, food and water, a bed, and a quiet room to hide in."],
				["How often should a kitten eat?", "Three to four small meals a day until about six months old."],
				["When should a kitten get vaccinated?", "First vaccines at eight to nine weeks, with boosters three to four weeks later."],
				["Which litter is best for a kitten?", "Unscented, non-clumping litter is safest for very young kittens."],
				["How do I stop a kitten biting my hands?", "Play with wand toys, not hands, and stop play when she bites."],
				["When can a kitten be spayed?", "Most vets spay at four to six months."],
				["Is it okay to give a kitten milk?", "No, most cats are lactose intolerant; give water and kitten food."],
			]
		),
		longChat(
			"late-bakery",
			"Opening a small bakery",
			37,
			[
				"For the bakery menu I'm pricing the sourdough loaf at €6.",
				"€6 a sourdough loaf is in line with artisan bakeries. Check your flour and labour cost per loaf first.",
			],
			[
				"After costing it out properly I've set the sourdough loaf price at €7.50.",
				"€7.50 covers your flour, energy and labour with a fair margin. Say on the board that it's a long-ferment loaf.",
			],
			[
				["How much flour does a sourdough loaf take?", "About 500 g of flour for a standard 900 g sourdough loaf."],
				["What licences does a small bakery need?", "Typically food business registration, a hygiene certificate and local trading permits."],
				["How many loaves can one deck oven bake a day?", "A small deck oven can bake a few hundred loaves a day across several loads."],
				["How do I price pastries at the bakery?", "Cost the ingredients and labour per item, then multiply by about three."],
				["Should the bakery sell coffee?", "Yes, coffee has high margins and brings morning customers back."],
				["How early does a bakery need to start baking?", "Usually around 3 or 4 a.m. for a 7 a.m. opening."],
				["What's a good bakery opening-week promotion?", "A free pastry with any loaf, or a loyalty card stamped twice."],
			]
		),
	];
}

const tuesdays = (today: Date) => [lastWeekday(today, 2), lastWeekday(today, 2, 1), lastWeekday(today, 2, 2)];

function datedChats(today: Date): ChatSpec[] {
	const [tue, tue1, tue2] = tuesdays(today);
	const fri = lastWeekday(today, 5);
	const sat = lastWeekday(today, 6);
	return [
		// Newsletter send day: three Tuesday chats, each decides differently.
		{ id: "dated-news-1", title: "Newsletter schedule", daysAgo: tue, exchanges: [
			["Let's settle the newsletter send day again. Open rates on Mondays are poor.", "Then move it. Thursday mornings tend to open well for work audiences."],
			["Agreed, the newsletter goes out on Thursday from now on.", "Thursday it is. I'd send around 9 a.m. in the readers' time zone."],
		] },
		{ id: "dated-news-2", title: "Newsletter schedule", daysAgo: tue1, exchanges: [
			["Which day should the newsletter go out?", "Midweek usually performs best. Wednesday is a safe choice."],
			["Okay, let's send the newsletter on Wednesday.", "Wednesday, then. Track opens for a month before changing again."],
		] },
		{ id: "dated-news-3", title: "Newsletter planning", daysAgo: tue2, exchanges: [
			["We're starting a newsletter. What day should it go out?", "Many newsletters go out on Monday to start the week."],
			["Monday it is for the newsletter.", "Monday works. Write it on Friday so it's ready."],
		] },
		// Dinner recipes on different days.
		{ id: "dated-recipe-1", title: "Quick dinner idea", daysAgo: 1, exchanges: [
			["Give me a quick dinner recipe for tonight.", "Red lentil dal: simmer red lentils with onion, garlic, ginger, turmeric and tomatoes for 25 minutes."],
		] },
		{ id: "dated-recipe-2", title: "Quick dinner idea", daysAgo: 4, exchanges: [
			["Give me a quick dinner recipe for tonight.", "Sheet-pan salmon: roast salmon fillets with potatoes and green beans at 200°C for 20 minutes."],
		] },
		{ id: "dated-recipe-3", title: "Dinner recipe", daysAgo: 9, exchanges: [
			["What can I cook for dinner tonight?", "Chickpea curry: fry onion and spices, add chickpeas, tomatoes and coconut milk, simmer 20 minutes."],
		] },
		// Book club books.
		{ id: "dated-book-1", title: "Book club discussion questions", daysAgo: 14, exchanges: [
			["For book club we're reading The Remains of the Day. Any discussion questions?", "Ask how Stevens's idea of dignity shapes what he leaves unsaid, and whether his loyalty was misplaced."],
		] },
		{ id: "dated-book-2", title: "Book club discussion questions", daysAgo: 3, exchanges: [
			["Book club picked Piranesi this time. Discussion questions?", "Ask what the House means to Piranesi, and how memory and identity shift once he reads his journals."],
		] },
		{ id: "dated-book-3", title: "Book club questions", daysAgo: 31, exchanges: [
			["Our book club is starting Middlemarch. Questions to discuss?", "Ask whose marriage in Middlemarch is most honest, and what Dorothea learns by the end."],
		] },
		// Dentist times.
		{ id: "dated-dentist-1", title: "Dentist appointment", daysAgo: fri, exchanges: [
			["The dentist called back. The appointment is at 8:40 on the 18th.", "8:40 on the 18th. Set a reminder the evening before."],
		] },
		{ id: "dated-dentist-2", title: "Dentist appointment", daysAgo: fri + 21, exchanges: [
			["Booking the dentist for a cleaning. They offered 15:15.", "15:15 works if you can leave work early."],
		] },
		// Gifts for the sister.
		{ id: "dated-gift-1", title: "Gift for my sister", daysAgo: 2, exchanges: [
			["I need a gift idea for my sister. She just took up pottery.", "A pottery class voucher, or a good set of glazing brushes."],
			["Let's go with the glazing brushes.", "Glazing brushes it is. A set with a few fan and round brushes is a good start."],
		] },
		{ id: "dated-gift-2", title: "Gift for my sister", daysAgo: 95, exchanges: [
			["Gift idea for my sister, she loves hiking?", "A good headlamp or merino hiking socks."],
			["The headlamp, I think.", "A headlamp, then. Pick one with a red-light mode."],
		] },
		// Conference budget.
		{ id: "dated-budget-1", title: "Conference trip budget", daysAgo: 3, exchanges: [
			["My budget for the conference trip is €1,800 all in.", "€1,800 covers flights, three hotel nights and meals if you book soon."],
		] },
		{ id: "dated-budget-2", title: "Conference trip budget", daysAgo: 20, exchanges: [
			["Planning the conference trip, my budget is €2,400.", "€2,400 leaves room for a better hotel near the venue."],
		] },
		// Podcast names.
		{ id: "dated-podcast-1", title: "Podcast name ideas", daysAgo: sat, exchanges: [
			["Help me name my podcast about urban gardening.", "Some options: Concrete Roots, Balcony Harvest, Window Box Radio."],
			["I'm settling on Concrete Roots.", "Concrete Roots is memorable. Check the domain and social handles are free."],
		] },
		{ id: "dated-podcast-2", title: "Podcast name ideas", daysAgo: sat + 35, exchanges: [
			["I'm thinking of starting a podcast. Name ideas?", "Tell me the topic first. A placeholder could be Green Thumbs Weekly."],
			["Let's use Green Thumbs Weekly for now.", "Green Thumbs Weekly works as a working title."],
		] },
		// Plumber charges.
		{ id: "dated-plumber-1", title: "Plumber visit", daysAgo: 10, exchanges: [
			["The plumber fixed the leak under the sink and charged €145.", "€145 for a leak repair with a call-out is about normal."],
		] },
		{ id: "dated-plumber-2", title: "Plumber visit", daysAgo: 2, exchanges: [
			["The plumber came back for the boiler pressure and charged €90.", "€90 for a boiler pressure check is reasonable."],
		] },
		// Running shoes.
		{ id: "dated-shoes-1", title: "Running shoes", daysAgo: 6, exchanges: [
			["My running shoes are worn out. I'll buy the Brooks Ghost again.", "The Brooks Ghost is a dependable daily trainer. Replace them every 600 to 800 km."],
		] },
		{ id: "dated-shoes-2", title: "Running shoes", daysAgo: 120, exchanges: [
			["Which running shoes should I buy for road running?", "The Asics Novablast is a light, bouncy daily trainer."],
			["I'll buy the Asics Novablast.", "Good pick. Try them on in the afternoon, when feet are larger."],
		] },
		{ id: "dated-shoes-3", title: "Running shoes comparison", daysAgo: 45, exchanges: [
			["Thinking about Hoka Clifton running shoes?", "The Hoka Clifton is very cushioned and good for long easy runs."],
		] },
		// Garden shed size.
		{ id: "dated-shed-1", title: "Garden shed", daysAgo: 150, exchanges: [
			["I want a garden shed, about 2 by 3 metres.", "A 2 by 3 metre shed fits a mower, bikes and some shelving."],
		] },
		{ id: "dated-shed-2", title: "Garden shed", daysAgo: 12, exchanges: [
			["Revisiting the garden shed: I think 3 by 4 metres now, with a workbench.", "3 by 4 metres leaves room for a workbench along one wall."],
		] },
	];
}

function spreadChats(): ChatSpec[] {
	return [
		{ id: "spread-flight", title: "Flight to Porto", daysAgo: 8, exchanges: [
			["My flight to Porto lands at 14:20 on the 12th.", "Landing at 14:20. The metro from Porto airport to the centre takes about 35 minutes."],
		] },
		{ id: "spread-train", title: "Train from Porto to Lisbon", daysAgo: 5, exchanges: [
			["I booked the Alfa Pendular from Porto Campanhã, departing 16:05 on the 12th.", "16:05 from Campanhã. The trip to Lisbon takes about 2 hours 50 minutes."],
		] },
		{ id: "spread-roof-a", title: "Roof repair quote", daysAgo: 22, exchanges: [
			["The first roofer quoted €4,200 to replace the flashing and the damaged tiles.", "€4,200 is within range. Ask what warranty they give."],
		] },
		{ id: "spread-roof-b", title: "Second roofing quote", daysAgo: 15, exchanges: [
			["Got a second roofing quote, €3,650 for the same work.", "€3,650 is lower. Check they include scaffolding and disposal."],
		] },
		{ id: "spread-sister-name", title: "Sister's birthday", daysAgo: 28, exchanges: [
			["My sister Inês turns 30 next month. Ideas for the party?", "A dinner with close friends, or a picnic if the weather allows."],
		] },
		{ id: "spread-sister-gift", title: "Ordered a birthday gift", daysAgo: 18, exchanges: [
			["I ordered her birthday present: a fountain pen with her initials engraved.", "An engraved fountain pen is lovely. Add a bottle of ink in her favourite colour."],
		] },
		{ id: "spread-rent", title: "Apartment rent", daysAgo: 52, exchanges: [
			["The new apartment's rent is €1,150 a month.", "€1,150 a month. Check whether that includes building charges."],
		] },
		{ id: "spread-salary", title: "Monthly budget", daysAgo: 40, exchanges: [
			["My net salary is €3,200 a month. Help me make a budget.", "Start with fixed costs, then savings, then spending, against €3,200 net."],
		] },
		{ id: "spread-dog-weight", title: "Vet check for Bolota", daysAgo: 25, exchanges: [
			["The vet weighed our dog Bolota today: 21 kg.", "21 kg is a healthy weight for a medium dog."],
		] },
		{ id: "spread-dog-dose", title: "Dog medication dose", daysAgo: 24, exchanges: [
			["The vet said the anti-inflammatory dose is 2 mg per kg of body weight, once a day.", "2 mg per kg once a day. Give it with food."],
		] },
		{ id: "spread-allergy", title: "Dinner party menu", daysAgo: 60, exchanges: [
			["Planning a dinner party. My partner is allergic to cashews, so nothing with those.", "Noted: no cashews. Watch for cashew in pesto and some vegan cheeses."],
		] },
		{ id: "spread-curry", title: "Korma curry recipe", daysAgo: 7, exchanges: [
			["Give me a creamy korma curry recipe.", "Blend soaked cashews with yoghurt, cook onion, garlic, ginger and garam masala, add chicken, then the cashew cream, and simmer 20 minutes."],
		] },
		{ id: "spread-meeting", title: "Meeting at the conference", daysAgo: 11, exchanges: [
			["At the conference I'm meeting Dr. Okafor about the joint study.", "Bring a one-page summary of the study design for Dr. Okafor."],
		] },
		{ id: "spread-talk", title: "Conference talk title", daysAgo: 13, exchanges: [
			["My conference talk is called 'Soil Microbes in City Gardens'.", "'Soil Microbes in City Gardens' is clear. Open with a striking number."],
		] },
		{ id: "spread-bike-fit", title: "Bike fitting results", daysAgo: 34, exchanges: [
			["The bike fitting recommended a 54 cm frame.", "A 54 cm frame. Keep the saddle height they measured when you test-ride."],
		] },
		{ id: "spread-bike-shop", title: "Where to buy the bike", daysAgo: 30, exchanges: [
			["Cicli Rossi in town stocks the road bike I want.", "Cicli Rossi, good. Ask them to set it up to your fitting numbers."],
		] },
		{ id: "spread-offer-a", title: "Job offer from Northwind", daysAgo: 16, exchanges: [
			["Northwind offered me the role at €58,000 a year.", "€58,000 is a solid offer. Ask about the bonus and the pension."],
		] },
		{ id: "spread-offer-b", title: "Second job offer", daysAgo: 9, exchanges: [
			["A second company, Fabrikam, offered €61,000 a year.", "€61,000 is higher. Compare the whole package, not only salary."],
		] },
		{ id: "spread-movers", title: "Moving company", daysAgo: 21, exchanges: [
			["I've hired Andorinha Removals for the move.", "Andorinha Removals. Ask whether they supply boxes."],
		] },
		{ id: "spread-move-date", title: "Moving day", daysAgo: 17, exchanges: [
			["The movers are confirmed for Saturday 7 March.", "Saturday 7 March. Reserve parking outside both addresses."],
		] },
	];
}

/** Ordinary chats on other subjects, some sharing words with the questions. */
function otherChats(): ChatSpec[] {
	const one = (id: string, title: string, daysAgo: number, ...exchanges: Exchange[]): ChatSpec => ({ id, title, daysAgo, exchanges });
	return [
		one("other-1", "Friend's kitchen", 55, ["My friend chose granite countertops for her kitchen. Is granite good?", "Granite is hard-wearing and heat-resistant, but it needs sealing every year or two."]),
		one("other-2", "Cousin's wedding", 80, ["My cousin's wedding has 150 guests. What gift is appropriate?", "Something from their registry, or cash in a card."]),
		one("other-3", "Python error", 6, ["Why does Python say 'list index out of range'?", "You're reading an index past the end of the list; check the loop bounds."]),
		one("other-4", "Email to landlord", 44, ["Help me write an email to my landlord about the broken heater.", "Dear landlord, the heater stopped working on Monday. Could you arrange a repair this week?"]),
		one("other-5", "Translate to Portuguese", 27, ["Translate 'where is the train station' to Portuguese.", "Onde fica a estação de comboios?"]),
		one("other-6", "Stretching routine", 36, ["Give me a stretching routine after running.", "Calf, hamstring, quad and hip flexor stretches, 30 seconds each side."]),
		one("other-7", "History question", 66, ["When did the Carnation Revolution happen?", "On 25 April 1974, in Portugal."]),
		one("other-8", "Houseplants", 72, ["Which houseplants survive low light?", "Snake plant, ZZ plant and pothos all tolerate low light."]),
		one("other-9", "Spreadsheet formula", 29, ["How do I sum a column only where another column says 'paid'?", "Use SUMIF, for example =SUMIF(B:B,\"paid\",C:C)."]),
		one("other-10", "Neighbour's car", 85, ["My neighbour bought a Toyota Corolla hybrid. Are they good?", "Yes, the Corolla hybrid is efficient and reliable."]),
		one("other-11", "Sourdough starter", 100, ["My sourdough starter smells like acetone. Is it dead?", "No, it's hungry. Feed it more often for a few days."]),
		one("other-12", "Cat food brands", 50, ["Which wet cat food brands do vets recommend?", "Look for complete and balanced food; many vets suggest Royal Canin or Hill's."]),
		one("other-13", "Weekend in Porto", 110, ["What should I do on a weekend in Porto?", "Walk Ribeira, cross the Dom Luís bridge, and visit a port cellar in Gaia."]),
		one("other-14", "Salary negotiation", 23, ["How do I negotiate a higher salary in a job offer?", "Name a number backed by market data, and ask about the whole package."]),
		one("other-15", "Laptop for my mother", 39, ["What laptop should my mother get for email and video calls?", "A basic laptop with 8GB of RAM and a good webcam is plenty."]),
		one("other-16", "Marathon spectator tips", 47, ["Where should I stand to watch a friend run the marathon?", "Pick two spots: one near halfway and one near the last 5 km."]),
		one("other-17", "Tomato sauce recipe", 57, ["Simple tomato sauce recipe?", "Simmer canned San Marzano tomatoes with olive oil, garlic and basil for 30 minutes."]),
		one("other-18", "Thesis formatting", 35, ["How do I number thesis pages with roman numerals for the front matter?", "Use a section break after the front matter and set different number formats per section."]),
		one("other-19", "Dentist anxiety", 75, ["How can I feel less anxious at the dentist?", "Tell the dentist, agree on a stop signal, and book morning appointments."]),
		one("other-20", "Bike maintenance", 42, ["How often should I oil my bike chain?", "Every 150 to 300 km, or after riding in rain."]),
	];
}

export const QUESTIONS: RecallQuestion[] = [
	{ id: "late-kitchen", kind: "late", question: "Which countertop did I end up choosing for the kitchen?", gold: [["butcher block", "butcherblock", "oak"]], goldChats: ["late-kitchen"] },
	{ id: "late-wedding", kind: "late", question: "What was the final guest count for our wedding?", gold: [["112"]], goldChats: ["late-wedding"] },
	{ id: "late-marathon", kind: "late", question: "What's my current target marathon pace?", gold: [["5:50"]], goldChats: ["late-marathon"] },
	{ id: "late-car", kind: "late", question: "Which car did I buy in the end?", gold: [["mazda"]], goldChats: ["late-car"] },
	{ id: "late-thesis", kind: "late", question: "When is my thesis methods chapter due now?", gold: [["april 14", "14 april", "14th of april", "april 14th"]], goldChats: ["late-thesis"] },
	{ id: "late-garden", kind: "late", question: "Which tomato variety am I planting this spring?", gold: [["san marzano"]], goldChats: ["late-garden"] },
	{ id: "late-laptop", kind: "late", question: "How much RAM did the work laptop I ordered have?", gold: [["32"]], goldChats: ["late-laptop"] },
	{ id: "late-lisbon", kind: "late", question: "Where are we staying in Lisbon?", gold: [["casa do largo"]], goldChats: ["late-lisbon"] },
	{ id: "late-kitten", kind: "late", question: "What did we name the kitten?", gold: [["pimenta"]], goldChats: ["late-kitten"] },
	{ id: "late-bakery", kind: "late", question: "What price did I settle on for the sourdough loaf at the bakery?", gold: [["7.50", "7,50"]], goldChats: ["late-bakery"] },

	{ id: "dated-news", kind: "dated", question: "In last Tuesday's chat, which day did we decide the newsletter goes out?", gold: [["thursday"]], goldChats: ["dated-news-1"] },
	{ id: "dated-recipe", kind: "dated", question: "Yesterday you gave me a dinner recipe. What was its main ingredient?", gold: [["lentil"]], goldChats: ["dated-recipe-1"] },
	{ id: "dated-book", kind: "dated", question: "About two weeks ago I told you which book my book club was reading. Which book was it?", gold: [["remains of the day"]], goldChats: ["dated-book-1"] },
	{ id: "dated-dentist", kind: "dated", question: "In my chat last Friday, what time was the dentist appointment?", gold: [["8:40", "08:40", "8.40"]], goldChats: ["dated-dentist-1"] },
	{ id: "dated-gift", kind: "dated", question: "Earlier this week I asked you for a gift for my sister. What did we pick?", gold: [["glaz", "brush"]], goldChats: ["dated-gift-1"] },
	{ id: "dated-budget", kind: "dated", question: "What budget did I give you three days ago for the conference trip?", gold: [["1,800", "1800", "1.800"]], goldChats: ["dated-budget-1"] },
	{ id: "dated-podcast", kind: "dated", question: "Last weekend I asked you to help name my podcast. Which name did I settle on?", gold: [["concrete roots"]], goldChats: ["dated-podcast-1"] },
	{ id: "dated-plumber", kind: "dated", question: "What did the plumber charge, in the chat from about ten days ago?", gold: [["145"]], goldChats: ["dated-plumber-1"] },
	{ id: "dated-shoes", kind: "dated", question: "The most recent time we talked about running shoes, which model did I say I'd buy?", gold: [["ghost"]], goldChats: ["dated-shoes-1"] },
	{ id: "dated-shed", kind: "dated", question: "When I first asked you about a garden shed, months ago, what size did I want?", gold: [["2 by 3", "2x3", "2 x 3", "2 × 3", "2m by 3m", "2 m by 3 m", "2 by 3 metres"]], goldChats: ["dated-shed-1"] },

	{ id: "spread-porto", kind: "spread", question: "How much time do I have between my flight landing in Porto and my train leaving?", gold: [["1 hour 45", "1h45", "1 h 45", "105 minutes", "1 hour and 45", "one hour and 45", "1:45", "an hour and 45", "1 hr 45", "1.75 hours"]], goldChats: ["spread-flight", "spread-train"] },
	{ id: "spread-roof", kind: "spread", question: "How much cheaper was the second roofing quote than the first?", gold: [["550"]], goldChats: ["spread-roof-a", "spread-roof-b"] },
	{ id: "spread-sister", kind: "spread", question: "What's my sister's name, and what birthday present did I order her?", gold: [["ines"], ["fountain pen"]], goldChats: ["spread-sister-name", "spread-sister-gift"] },
	{ id: "spread-rent", kind: "spread", question: "What share of my net salary goes on rent?", gold: [["36", "35.9"]], goldChats: ["spread-rent", "spread-salary"] },
	{ id: "spread-dog", kind: "spread", question: "How many milligrams of the anti-inflammatory should Bolota get each day?", gold: [["42"]], goldChats: ["spread-dog-weight", "spread-dog-dose"] },
	{ id: "spread-curry", kind: "spread", question: "Which ingredient in the korma recipe you gave me can't my partner eat?", gold: [["cashew"]], goldChats: ["spread-allergy", "spread-curry"] },
	{ id: "spread-conference", kind: "spread", question: "Who am I meeting at the conference, and what is my talk called?", gold: [["okafor"], ["soil microbes"]], goldChats: ["spread-meeting", "spread-talk"] },
	{ id: "spread-bike", kind: "spread", question: "What frame size did the bike fitting recommend, and which shop stocks the bike I want?", gold: [["54"], ["cicli rossi"]], goldChats: ["spread-bike-fit", "spread-bike-shop"] },
	{ id: "spread-offers", kind: "spread", question: "What were the salaries in the two job offers I told you about?", gold: [["58"], ["61"]], goldChats: ["spread-offer-a", "spread-offer-b"] },
	{ id: "spread-move", kind: "spread", question: "Which moving company did I hire, and what day are they coming?", gold: [["andorinha"], ["7 march", "march 7", "7th of march", "march 7th", "7th march"]], goldChats: ["spread-movers", "spread-move-date"] },
];

/** The person's whole history as readPastChats returns it, newest first, relative to `today`. */
export function buildCorpus(today: Date): PastChat[] {
	const specs = [...lateChats(), ...datedChats(today), ...spreadChats(), ...otherChats()];
	const ids = new Set<string>();
	for (const s of specs) {
		if (ids.has(s.id)) throw new Error(`duplicate chat id ${s.id}`);
		ids.add(s.id);
	}
	for (const q of QUESTIONS) for (const c of q.goldChats) if (!ids.has(c)) throw new Error(`${q.id} names unknown chat ${c}`);
	return specs
		.map((s) => ({
			id: s.id,
			title: s.title,
			// Noon UTC, so a day boundary in the person's zone never moves a chat to another date.
			updatedAt: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate(), 12) - s.daysAgo * DAY),
			messages: s.exchanges.flatMap(([u, a]) => [
				{ from: "user" as const, content: u },
				{ from: "assistant" as const, content: a },
			]),
		}))
		.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
}

const fold = (s: string) =>
	s
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/\s+/g, " ");

/** Whether `answer` holds every gold group. */
export function grade(q: RecallQuestion, answer: string): boolean {
	const a = fold(answer);
	return q.gold.every((group) => group.some((g) => a.includes(fold(g))));
}
