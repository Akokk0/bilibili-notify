import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ReactNode } from "react";

// 每次挂载各自持有缓存。卸载后让整棵对象一起回收，避免每个查询再挂一个 5 分钟的 GC 定时器。
export function createTestQueryClient() {
	return new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
}

export function renderWithQueryClient(node: ReactNode, client = createTestQueryClient()) {
	return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}
