// Customer testimonials supplied by the client (10 Dec 2026). Only the business name's spelling was
// changed. Keep each customer's wording and star rating as given; never add or invent one.
export type Review = {
  name: string;
  town: string;
  service: string;
  stars: 1 | 2 | 3 | 4 | 5;
  text: string;
};

export const REVIEWS: Review[] = [
  {
    name: "Lauren M.",
    town: "Port Orange",
    service: "Home clean",
    stars: 5,
    text: "Our house looked and smelled amazing when we got home. Everything was handled so professionally, and the team even noticed the little details I usually miss. We’ll definitely be booking again.",
  },
  {
    name: "Brandon R.",
    town: "New Smyrna Beach",
    service: "Vacation rental",
    stars: 4,
    text: "CleanNami made getting our rental ready between guests incredibly easy. They were on time, communicative, and the place was spotless. It saved us a huge amount of stress.",
  },
  {
    name: "Melissa T.",
    town: "Ormond Beach",
    service: "Deep clean",
    stars: 5,
    text: "I booked a deep clean before hosting family and was so impressed. The bathrooms, floors, kitchen, and baseboards all looked great. It felt like I had my weekend back.",
  },
  {
    name: "Chris & Amanda P.",
    town: "DeLand",
    service: "Vacation rental",
    stars: 5,
    text: "We own two rental homes in the area and have tried several cleaning services over the years. CleanNami has been the most reliable by far. They communicate clearly, show up when scheduled, and consistently leave the homes guest-ready. That kind of dependability makes a big difference for us.",
  },
  {
    name: "Diane S.",
    town: "Daytona Beach",
    service: "Home clean",
    stars: 5,
    text: "Easy to schedule and excellent service. My home was cleaned thoroughly without feeling rushed. I appreciated how friendly and respectful everyone was.",
  },
];
