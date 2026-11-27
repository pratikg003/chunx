/**
 * Readable labels for peers: an adjective and an animal derived from the
 * peerId, so every member of a session shows the same name for the same peer
 * without anything extra on the wire. With 64 × 64 names two peers in a full
 * session share one about 1% of the time, so the UI also shows `shortId`.
 */

const ADJECTIVES = [
  'Amber', 'Bold', 'Brave', 'Bright', 'Calm', 'Clever', 'Cosmic', 'Crimson',
  'Curious', 'Daring', 'Dusty', 'Eager', 'Fancy', 'Fierce', 'Gentle', 'Gilded',
  'Glad', 'Golden', 'Happy', 'Hidden', 'Humble', 'Icy', 'Jolly', 'Keen',
  'Kind', 'Lively', 'Lucky', 'Lunar', 'Mellow', 'Merry', 'Misty', 'Noble',
  'Nimble', 'Olive', 'Patient', 'Plucky', 'Polite', 'Proud', 'Quick', 'Quiet',
  'Rapid', 'Rosy', 'Rusty', 'Shiny', 'Silent', 'Silver', 'Sleepy', 'Smooth',
  'Snowy', 'Solar', 'Spry', 'Steady', 'Stormy', 'Sunny', 'Swift', 'Tidy',
  'Tiny', 'Velvet', 'Vivid', 'Wandering', 'Warm', 'Wild', 'Witty', 'Zesty',
] as const

const ANIMALS = [
  'Badger', 'Bat', 'Bear', 'Beaver', 'Bison', 'Camel', 'Cat', 'Cobra',
  'Crane', 'Crow', 'Deer', 'Dolphin', 'Dove', 'Duck', 'Eagle', 'Falcon',
  'Ferret', 'Finch', 'Fox', 'Frog', 'Gecko', 'Goat', 'Goose', 'Hare',
  'Hawk', 'Hedgehog', 'Heron', 'Ibis', 'Jaguar', 'Koala', 'Lemur', 'Lion',
  'Llama', 'Lynx', 'Mole', 'Moose', 'Newt', 'Otter', 'Owl', 'Panda',
  'Panther', 'Parrot', 'Pelican', 'Penguin', 'Puffin', 'Rabbit', 'Raven', 'Robin',
  'Salmon', 'Seal', 'Shark', 'Sloth', 'Sparrow', 'Squid', 'Swan', 'Tiger',
  'Toad', 'Turtle', 'Walrus', 'Weasel', 'Whale', 'Wolf', 'Wombat', 'Yak',
] as const

/** FNV-1a, 32-bit. Not cryptographic; it only has to spread peerIds evenly. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** e.g. `"Brave Otter"`. The same peerId always gives the same name. */
export function peerName(peerId: string): string {
  const hash = fnv1a(peerId)
  return `${ADJECTIVES[hash & 63]} ${ANIMALS[(hash >>> 6) & 63]}`
}

/** The first characters of the peerId, to tell apart two peers with the same name. */
export function shortId(peerId: string): string {
  return peerId.slice(0, 4)
}
