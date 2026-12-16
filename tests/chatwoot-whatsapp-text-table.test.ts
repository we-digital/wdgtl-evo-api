import assert from 'node:assert/strict';
import test from 'node:test';

import { chatwootMarkdownToWhatsapp } from '@api/integrations/chatbot/chatwoot/utils/chatwoot-whatsapp-text';

// Sent as before the rewrite, byte for byte: [Chatwoot markdown, WhatsApp text].
const UNCHANGED: Array<[string, string]> = [
  ['Hello 👋\n\n\nsee you  at 5 pm', 'Hello 👋\n\n\nsee you  at 5 pm'],
  ['Need:\n- passport\n- photo\n\n3. pay\n4. visit', 'Need:\n- passport\n- photo\n\n3. pay\n4. visit'],
  ['- a\n\n- b', '- a\n\n- b'],
  ['* a\n* b', '* a\n* b'],
  ['* **a**: x\n* *b*: y', '* *a*: x\n* _b_: y'],
  ['1. docs\n   - passport\n2. pay', '1. docs\n   - passport\n2. pay'],
  ['**Жирный** *курсив* ~~old~~', '*Жирный* _курсив_ ~old~'],
  ['**a *b* c** **d**, (*e*) «**f**»', '*a _b_ c* *d*, (_e_) «*f*»'],
  ['**bold *it* ~~st~~ `co`** end', '*bold _it_ ~st~ ```co```* end'],
  ['**😀 hi**', '*😀 hi*'],
  ['`a_b` `a*b`', '```a_b``` `a*b`'],
  ['Name:**Anna**', 'Name:*Anna*'],
  ['https://x.io/a_b, **https://x.io/c_d**', 'https://x.io/a_b, *https://x.io/c_d*'],
  ['Hello\n\n--\n\n**Anna**\n*BBC team*', 'Hello\n\n--\n\n*Anna*\n_BBC team_'],
  ['2 * 3 * 4 ** a ** **** * * *', '2 * 3 * 4 ** a ** **** * * *'],
  ['**Total: *', '**Total: *'],
  ['*a**', '*a**'],
  ['**a*', '**a*'],
  ['*one\ntwo*', '*one\ntwo*'],
  ['~~one\ntwo~~', '~~one\ntwo~~'],
  ['file_name_v2.pdf _i_ C:\\temp \\- x', 'file_name_v2.pdf _i_ C:\\temp \\- x'],
  ['# 5 villa', '# 5 villa'],
  ['[1](see below) [call](tel:+6281)', '[1](see below) [call](tel:+6281)'],
  ['<https://x.io/a_b>', '<https://x.io/a_b>'],
  ['__b__ __ __ ____', '__b__ __ __ ____'],
  ['![pic](https://x.io/a.png)', '![pic](https://x.io/a.png)'],
];

const FIXED: Array<[string, string, string]> = [
  ['bold over lines', '**one\ntwo**', '*one*\n*two*'],
  ['bold over an empty line', '**one\n\ntwo** x', '*one*\n\n*two* x'],
  ['bold over a list', '**- a\n3. b**', '- *a*\n3. *b*'],
  ['bold and italic', '***both***', '_*both*_'],
  ['bold inside italic', '*a **b** c*', '_a *b* c_'],
  ['italic at the end of bold', '**a *b***', '*a _b_*'],
  ['bold at the end of italic', '*a **b***', '_a *b*_'],
  ['strike around bold', '~~**x**~~', '~*x*~'],
  ['stars of hotels', 'hotels 3*, 4* and 5*', 'hotels 3*, 4* and 5*'],
  ['multiplication', '5*6*7 2**3**4', '5*6*7 2**3**4'],
  ['stars in an address', 'https://x.io/a*b*c?d=**e** **f**', 'https://x.io/a*b*c?d=**e** *f*'],
  ['stars in code', '`*x*` ```\n**y**\n```', '`*x*` ```\n**y**\n```'],
  ['backtick as an apostrophe', 'It`s ok that`s', 'It`s ok that`s'],
  ['heading', '## Fees\n### **Docs**', '*Fees*\n*Docs*'],
  ['mark against a letter or a digit', 'in**side**word **Total:**5', 'insideword Total:5'],
  ['link', '[site](https://x.io/a)', 'site: https://x.io/a'],
  ['link with escapes', '[a](https://x.io/a\\_b\\(1\\))', 'a: https://x.io/a_b(1)'],
  ['label is the address', '[https://x.io](https://x.io) [x.io](https://www.x.io/)', 'https://x.io https://www.x.io/'],
  ['bold link', '**[Open](https://x.io)**', '*Open:* https://x.io'],
  ['bold up to a link and a full stop', '**see [a](https://x.io).**', '*see a:* https://x.io.'],
  ['punctuation after a link stays', '[a](https://x.io/b), [a](https://x.io/c).', 'a: https://x.io/b, a: https://x.io/c.'],
  ['a letter never joins a link', '[a](https://x.io/b)c', 'a: https://x.io/b c'],
];

test('texts WhatsApp already showed right stay byte for byte', () => {
  for (const [input, expected] of UNCHANGED) assert.equal(chatwootMarkdownToWhatsapp(input), expected);
});

for (const [name, input, expected] of FIXED) {
  test(`WhatsApp text: ${name}`, () => assert.equal(chatwootMarkdownToWhatsapp(input), expected));
}

test('a star in a mentioned name does not format the text around it', () => {
  assert.equal(
    chatwootMarkdownToWhatsapp('[@A*b](mention://whatsapp/628111%40lid/A*b) and [@C*d](mention://whatsapp/628112/C*d)'),
    '@628111 and @628112',
  );
});
