import { defineConfig } from 'vite';

// dev.js 每次从当前源码新启 API，并把临时内部端口注入这里。
// build 不需要代理，不能因为缺少该变量而阻断生产构建。
export default defineConfig(({ command }) => {
  const apiPort = process.env.MYLUBAOBAO_PORT?.trim();
  if (command === 'serve' && (!apiPort || !/^\d{1,5}$/.test(apiPort))) {
    throw new Error('请通过 npm run dev 启动本地预览：API 内部端口由 dev.js 自动分配。');
  }
  return {
    build: { rollupOptions: { input: {
      main: 'index.html',
      'participant-ppt': 'src/features/participant/participant-ppt.ts',
      'participant-keynote': 'src/features/participant/participant-keynote.tsx',
    }, output: { entryFileNames: chunk => chunk.name === 'participant-ppt' || chunk.name === 'participant-keynote'
      ? 'assets/[name].js' : 'assets/[name]-[hash].js' } } },
    server: {
      host: '127.0.0.1',
      strictPort: true,
      ...(apiPort ? { proxy: { '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false } } } : {}),
    },
  };
});
