"""Local two-browser regression. Requires npm run build, Python Playwright and Chromium.

Run python scripts/test-course-paging.py path/to/sample.pptx with a trusted deck
whose first two slides are visible. All test data stays on loopback in a temp dir.
"""
from contextlib import contextmanager
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
SERVER = """
import {join,resolve} from 'node:path';
import {createApp} from './src/server/app.ts';
import {createLocalAdminAuth} from './src/server/modules/auth/local-admin-auth.ts';
const dir = process.argv[1];
const app = createApp({
  databasePath: join(dir, 'test.sqlite'), assetDirectory: join(dir, 'assets'),
  distDirectory: resolve('dist'), adminAuth: createLocalAdminAuth(join(dir, 'auth.json'))
});
console.log(await app.listen({host:'127.0.0.1', port:0}));
process.stdin.on('end', async () => { await app.close(); process.exit(0); }).resume();
"""


@contextmanager
def server(directory):
    cmd = ['node', '--input-type=module', '-e', SERVER, str(directory)]
    with subprocess.Popen(cmd, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as proc:
        try:
            url = proc.stdout.readline().strip()
            assert url.startswith('http://127.0.0.1:')
            yield url
        finally:
            proc.stdin.close()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.terminate()


def deck(directory, count):
    file = directory / f'deck-{count}.html'
    file.write_text(f"""<!doctype html><html><body><output>1</output><script>
      window.mylubaobaoCourse = {{
        page: 1, count: {count},
        next() {{ this.goToPage(this.page + 1) }},
        prev() {{ this.goToPage(this.page - 1) }},
        goToPage(n) {{
          this.page = Math.min(this.count, Math.max(1, n));
          document.querySelector('output').textContent = this.page;
        }}
      }};
    </script></body></html>""", encoding='utf-8')
    return file


def run(browser, base, directory, pptx):
    admin, stage = [browser.new_page(viewport={'width': 1600, 'height': 940}) for _ in range(2)]
    for page in (admin, stage):
        page.route('**/*', lambda route: route.continue_()
                   if route.request.url.startswith((base + '/', 'blob:', 'data:')) else route.abort())
    setup = admin.request.post(base + '/api/auth/setup', data={'password': secrets.token_hex(20)})
    assert setup.ok
    code = admin.request.post(base + '/api/stage/pairing', data={}).json()['code']
    paired = stage.request.post(base + '/api/stage/pair', data={'code': code})
    assert paired.ok
    writes = []
    stage.on('request', lambda r: writes.append(r.post_data_json['page'])
             if r.method == 'PATCH' and r.url.endswith('/course-page') else None)
    for page, role, path in [(admin, '管理人员', 'admin'), (stage, '主讲人', 'stage')]:
        page.goto(base + '/#/' + path)
        page.get_by_role('button', name=re.compile(role)).click()

    first, second = deck(directory, 5), deck(directory, 3)
    plain = directory / 'plain.html'
    plain.write_text('<html><body><h1>Static</h1></body></html>', encoding='utf-8')
    admin.locator('.course-strip input[type=file]').set_input_files([first, pptx, second, plain])
    expect(admin.locator('.course-card-select')).to_have_count(4, timeout=30000)
    pager = admin.locator('.console-pager')
    previous = pager.get_by_role('button', name='上一页')
    following = pager.get_by_role('button', name='下一页')

    def select(file):
        admin.get_by_role('button', name='在讲台显示课件 ' + file.name, exact=True).click()

    def check(n, count=None):
        expect(pager.locator('.console-page-current')).to_have_text(str(n))
        if count:
            expect(pager.locator('.console-page-total')).to_have_text('/ ' + str(count))
        for page in (admin, stage):
            if count:
                expect(page.frame_locator('iframe.course-h5').locator('output')).to_have_text(str(n))
            else:
                expect(page.locator('.course-ppt')).to_have_attribute('data-page', str(n), timeout=20000)
                expect(page.locator('.course-ppt-viewport')).to_be_visible()

    select(first)
    expect(following).to_be_enabled()
    admin.locator('button.console-page').click()
    edit = admin.locator('.console-page-input')
    edit.fill('5')
    edit.press('Enter')
    admin.get_by_role('button', name='课件', exact=True).first.click()
    admin.get_by_role('button', name='上课', exact=True).click()
    check(5, 5)
    expect(following).to_be_disabled()

    # Force a genuine revision conflict after the admin click but before the server receives it.
    # WorkBuddy 的 course-page 不推进会议主 revision，因此用另一条控台命令（倒计时配置）制造真实冲突；
    # 同时验证讲台在切课件前并发翻到旧课件第 4 页时，不会把旧页码带到新课件上。
    attempts = []
    concurrent_page = {}

    def concurrent_turn(route):
        command = route.request.post_data_json
        if command['action'] == 'select-course':
            if not attempts:
                current = admin.request.get(base + '/api/meetings/current').json()
                response = stage.request.patch(base + '/api/meetings/' + current['id'] + '/course-page', data={
                    'page': 4, 'assetId': current['layouts']['display']['activeCourseId'],
                    'expectedPageRevision': current['coursePage']['revision']})
                assert response.ok
                concurrent_page['page'] = response.json()['coursePage']['page']
                bumped = admin.request.post(base + '/api/meetings/' + current['id'] + '/commands', data={
                    'action': 'countdown', 'operation': 'configure', 'durationMs': 600000,
                    'requestId': 'test-concurrent-bump', 'expectedRevision': current['revision']})
                assert bumped.ok
            attempts.append(command['expectedRevision'])
        route.continue_()

    admin.route('**/commands', concurrent_turn)
    select(pptx)
    check(1)
    assert concurrent_page.get('page') == 4
    assert len(attempts) == 2 and attempts[1] == attempts[0] + 1
    admin.unroute('**/commands', concurrent_turn)
    expect(previous).to_be_disabled()
    following.click()
    check(2)
    select(second)
    check(1, 3)
    assert not writes, 'Mounting and director updates must not trigger stage PATCH'
    stage.keyboard.press('PageDown')
    check(2, 3)
    stage.keyboard.press('ArrowLeft')
    check(1, 3)
    assert writes == [2, 1]
    select(plain)
    expect(stage.frame_locator('iframe.course-h5').locator('h1')).to_have_text('Static')
    expect(pager).to_have_count(0)
    for file in (first, second, pptx, first):
        select(file)
    check(1, 5)


if __name__ == '__main__':
    sample = Path(sys.argv[1]).resolve(strict=True)
    with tempfile.TemporaryDirectory() as temp, server(temp) as url, sync_playwright() as pw:
        chromium = pw.chromium.launch()
        try:
            run(chromium, url, Path(temp), sample)
            print('PASS course paging')
        finally:
            chromium.close()
