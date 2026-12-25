/* encryption-new with the browsers swapped: Firefox creates the profile and Chromium joins. */
import { newProfile } from './encryption-new.js';

export default (h) => newProfile(h, 'firefox', 'chromium');
