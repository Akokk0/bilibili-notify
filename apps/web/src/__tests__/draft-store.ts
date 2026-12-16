import { useDraftStore } from "../store/draft";

export function resetDraftStore() {
	useDraftStore.setState(useDraftStore.getInitialState());
}
