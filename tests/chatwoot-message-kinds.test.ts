import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CANNOT_SHOW,
  MESSAGE_KINDS,
  messageKindMarks,
  isPhoneOnly,
  messageKindText,
  phoneOnlyReplacement,
} from '../src/api/integrations/chatbot/chatwoot/utils/chatwoot-message-kinds';

test('a poll shows its question and options, whatever the version and wrapper', () => {
  const poll = { name: 'When?', options: [{ optionName: 'Monday' }, { optionName: 'Friday' }] };
  for (const type of ['pollCreationMessage', 'pollCreationMessageV2', 'pollCreationMessageV3'])
    assert.equal(messageKindText({ [type]: poll, messageContextInfo: {} }), '*Poll*\nWhen?\n- Monday\n- Friday');
  assert.equal(
    messageKindText({ ephemeralMessage: { message: { pollCreationMessageV3: poll } } }),
    '*Poll*\nWhen?\n- Monday\n- Friday',
  );
});

test('a company template shows its text and buttons in both stored shapes', () => {
  assert.equal(
    messageKindText({
      templateMessage: {
        hydratedTemplate: {
          hydratedTitleText: 'Order',
          hydratedContentText: 'Ready to collect',
          hydratedFooterText: 'Shop',
          hydratedButtons: [
            { quickReplyButton: { id: '1', displayText: 'Thanks' } },
            { urlButton: { displayText: 'Track', url: 'https://example.test/t' } },
          ],
        },
      },
    }),
    'Order\nReady to collect\nShop\n[Thanks]\n[Track] https://example.test/t',
  );
  const interactive = {
    header: { title: 'Sale' },
    body: { text: 'Today only' },
    footer: { text: 'Shop' },
    nativeFlowMessage: {
      buttons: [
        { name: 'cta_url', buttonParamsJson: '{"display_text":"Open","url":"https://example.test/s"}' },
        { name: 'broken', buttonParamsJson: '{' },
      ],
    },
    carouselMessage: { cards: [{ body: { text: 'Card one' } }, { body: { text: 'Card two' } }] },
  };
  const expected = 'Sale\nToday only\nShop\n[Open] https://example.test/s\nCard one\nCard two';
  assert.equal(messageKindText({ templateMessage: { interactiveMessageTemplate: interactive } }), expected);
  assert.equal(messageKindText({ interactiveMessage: interactive }), expected);
  assert.equal(messageKindText({ templateMessage: {} }), 'Company message without text');
  assert.equal(
    messageKindText({
      buttonsMessage: {
        contentText: 'Confirm?',
        footerText: 'Bank',
        buttons: [{ buttonText: { displayText: 'Yes' } }],
      },
    }),
    'Confirm?\nBank\n[Yes]',
  );
});

test('products and orders show the price WhatsApp multiplied by 1000', () => {
  assert.equal(
    messageKindText({
      productMessage: {
        product: {
          title: 'Tour',
          description: 'One day',
          priceAmount1000: { low: 1_500_000_000, high: 0, unsigned: false },
          currencyCode: 'IDR',
        },
      },
    }),
    '*Product*\nTour\n1,500,000 IDR\nOne day',
  );
  // Above 32 bits: 5,000,000 IDR.
  assert.equal(
    messageKindText({
      orderMessage: {
        orderTitle: 'Shop',
        itemCount: 2,
        totalAmount1000: { low: 705_032_704, high: 1, unsigned: false },
        totalCurrencyCode: 'IDR',
      },
    }),
    '*Order*\nShop\nItems: 2\n5,000,000 IDR',
  );
  assert.equal(messageKindText({ productMessage: { product: { title: 'Tour' } } }), '*Product*\nTour');
});

test('an invitation never shows its code, a sticker is named', () => {
  assert.equal(
    messageKindText({ groupInviteMessage: { groupName: 'Trip', caption: 'Join us', inviteCode: 'secretcode' } }),
    '*Invitation to a WhatsApp group*\nTrip\nJoin us',
  );
  assert.equal(messageKindText({ lottieStickerMessage: { message: { stickerMessage: {} } } }), 'Animated sticker');
});

test('an event shows its name, Bali time and place', () => {
  const event = {
    name: 'Signing',
    startTime: { low: 1_797_573_600, high: 0, unsigned: false },
    location: { name: 'Office', address: 'Jl. Raya 1' },
    description: 'Bring the passport',
    joinLink: 'https://example.test/j',
  };
  const rest =
    'Signing\n18 Dec 2026, 14:00 (Bali time)\nOffice\nJl. Raya 1\nBring the passport\nhttps://example.test/j';
  assert.equal(messageKindText({ eventMessage: event }), `*Event*\n${rest}`);
  assert.equal(messageKindText({ eventMessage: { ...event, isCanceled: true } }), `*Cancelled event*\n${rest}`);
  assert.equal(messageKindText({ eventMessage: { name: 'Later' } }), '*Event*\nLater');
});

test('a list shows its entries, an answer to a button the chosen text', () => {
  assert.equal(
    messageKindText({
      listMessage: {
        title: 'Menu',
        description: 'Pick one',
        buttonText: 'Open',
        sections: [{ title: 'Visa', rows: [{ title: 'KITAS', rowId: '1' }, { title: 'VOA' }] }],
        footerText: 'Shop',
      },
    }),
    'Menu\nPick one\nVisa\n- KITAS\n- VOA\nShop',
  );
  assert.equal(messageKindText({ buttonsResponseMessage: { selectedDisplayText: 'Yes' } }), 'Yes');
  assert.equal(messageKindText({ templateButtonReplyMessage: { selectedDisplayText: 'No' } }), 'No');
  assert.equal(messageKindText({ interactiveResponseMessage: { body: { text: 'Done' } } }), 'Done');
  assert.equal(
    messageKindText({ listResponseMessage: { title: 'KITAS', singleSelectReply: { selectedRowId: '1' } } }),
    'KITAS',
  );
});

test('a wrapped message shows what is inside, a kind without text says so', () => {
  assert.equal(
    messageKindText({ groupMentionedMessage: { message: { extendedTextMessage: { text: 'Hello all' } } } }),
    'Hello all',
  );
  assert.equal(
    messageKindText({ pollCreationMessageV4: { message: { pollCreationMessageV3: { name: 'When?' } } } }),
    '*Poll*\nWhen?',
  );
  assert.equal(messageKindText({ questionMessage: { message: { conversation: 'Why?' } } }), 'Why?');
  assert.equal(messageKindText({ botInvokeMessage: {} }), CANNOT_SHOW);
  assert.deepEqual(messageKindMarks({ botInvokeMessage: { message: { listMessage: { title: 'Menu' } } } }), {
    no_auto_reply: true,
    quiet: true,
  });
  assert.deepEqual(messageKindMarks({ questionMessage: { message: { conversation: 'Why?' } } }), {
    no_auto_reply: true,
  });
  assert.equal(messageKindText({ stickerPackMessage: { name: 'x' } }), CANNOT_SHOW);
  for (const kind of MESSAGE_KINDS) assert.ok(messageKindText({ [kind]: {} }), kind);
});

test('technical messages and unknown kinds make no line', () => {
  for (const kind of [
    'protocolMessage',
    'senderKeyDistributionMessage',
    'reactionMessage',
    'encReactionMessage',
    'pollUpdateMessage',
    'encEventResponseMessage',
    'encCommentMessage',
    'keepInChatMessage',
    'pinInChatMessage',
    'albumMessage',
    'editedMessage',
    'secretEncryptedMessage',
    'messageHistoryBundle',
    'somethingNew',
  ])
    assert.equal(messageKindText({ [kind]: { text: 'x' } }), undefined, kind);
});

test('ordinary messages and view-once media are left alone', () => {
  for (const message of [
    null,
    undefined,
    { conversation: 'hello' },
    { imageMessage: { caption: 'photo' } },
    { viewOnceMessageV2: { message: { imageMessage: {} } } },
  ]) {
    assert.equal(messageKindText(message), undefined);
    assert.deepEqual(messageKindMarks(message), {});
  }
});

test('nothing automatic answers a kind; only company messages are quiet', () => {
  for (const kind of MESSAGE_KINDS)
    assert.deepEqual(
      messageKindMarks({ [kind]: {} }),
      ['templateMessage', 'buttonsMessage', 'interactiveMessage', 'listMessage', 'highlyStructuredMessage'].includes(
        kind,
      )
        ? { no_auto_reply: true, quiet: true }
        : { no_auto_reply: true },
    );
});

test("WhatsApp's placeholder is one line, and the message itself takes its place", () => {
  const line = 'Message only visible on the phone. Open it on the phone.';
  assert.equal(messageKindText({ placeholderMessage: { type: 0 }, messageContextInfo: {} }), line);
  assert.equal(isPhoneOnly({ message: { placeholderMessage: { type: 0 } } }), true);
  assert.equal(isPhoneOnly({ message: { conversation: 'x' } }), false);
  assert.equal(phoneOnlyReplacement({ conversation: 'It is *ready*' }), 'It is **ready**');
  assert.equal(phoneOnlyReplacement({ extendedTextMessage: { text: 'ready' } }), 'ready');
  assert.equal(phoneOnlyReplacement({ imageMessage: { caption: 'passport' } }), 'passport\n' + line);
  assert.equal(phoneOnlyReplacement({ audioMessage: {} }), undefined);
});
