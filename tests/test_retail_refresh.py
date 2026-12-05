"""Regression: the visual redesign does not change the paid-search lead funnel.

Run from stellar_V2 worktree: py -3 -m unittest discover -s tests -v
No mail, Google, Cloudflare, Render, or ad-account calls are made.
"""
from html.parser import HTMLParser
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import server


class Markup(HTMLParser):
    def __init__(self, data: str):
        super().__init__()
        self.elements: list[tuple[str, dict[str, str | None]]] = []
        self.feed(data)

    def items(self, tag_name: str, **attrs: str):
        return [
            values for tag, values in self.elements
            if tag == tag_name and all(values.get(key) == value for key, value in attrs.items())
        ]

    def handle_starttag(self, tag, attrs):
        self.elements.append((tag, dict(attrs)))


class RetailRefreshTests(unittest.TestCase):
    def setUp(self):
        self.config = patch.dict(server.app.config, {
            'TESTING': True,
            'CJ_ANALYTICS_ENABLED': True,
            'CJ_SEO_INDEXABLE': '1',
            'CJ_VIDEO_SCHEMA_ENABLED': '0',
            'CJ_GOOGLE_TAG_ENABLED': '1',
            'CJ_GOOGLE_TAG_ID': 'GTM-TQ6SDXNL',
        })
        self.config.start()
        self.addCleanup(self.config.stop)
        self.client = server.app.test_client()

    def retail(self):
        return self.client.get(
            '/retail-analytics-software?utm_source=google&utm_medium=cpc'
            '&utm_campaign=codejet_retail_analytics&utm_content=inline_retail_funnel_v3',
            base_url='https://codejet.app',
        )

    def test_two_color_message_and_one_usable_video_and_form(self):
        response = self.retail()
        self.assertEqual(response.status_code, 200)
        body = response.get_data(as_text=True)
        doc = Markup(body)
        self.assertEqual(len(doc.items('h1')), 1)
        self.assertIn('Less Reporting.', body)
        self.assertIn('Faster Answers.', body)
        self.assertIn('cj-refresh-ink', body)
        self.assertIn('cj-refresh-red', body)
        self.assertIn('cj-refresh-hero', body)
        self.assertIn('codejet-retail-refresh.css', body)
        self.assertEqual(len(doc.items('aside', id='retail-video')), 1)
        self.assertEqual(len(doc.items('iframe', id='stream-player')), 1)
        self.assertEqual(len(doc.items('button', id='demo-play')), 1)
        self.assertEqual(len(doc.items('div', id='demo-video-shell')), 1)
        self.assertEqual(len(doc.items('div', id='demo-video-ended')), 1)
        self.assertEqual(len(doc.items('button', id='demo-replay')), 1)
        self.assertIn('demo-play-locked', body)
        self.assertIn('codejet-demo.js', body)
        video = doc.items('iframe', id='stream-player')[0]
        options = parse_qs(urlsplit(video['src']).query)
        # Stream treats an autoplay query flag as enabled even when its value is false.
        self.assertNotIn('autoplay', options)
        self.assertNotIn('muted', options)
        self.assertEqual(options['preload'], ['metadata'])
        self.assertEqual(options['startTime'], ['0'])
        self.assertEqual(len(doc.items('form', id='codejet-demo-form')), 1)
        form = doc.items('form', id='codejet-demo-form')[0]
        self.assertEqual(form['action'], '/send_email')
        self.assertEqual(form['method'], 'post')
        self.assertIn('data-cj-demo-form', form)
        self.assertEqual(len(doc.items('aside', id='demo-contact')), 1)
        self.assertEqual(len(doc.items('a', href='#retail-video')), 2)  # Header and hero CTA.
        self.assertTrue(doc.items('a', href='#demo-contact'))
        self.assertEqual(len(doc.items('input', name='g-recaptcha-response')), 1)
        self.assertEqual(len(doc.items('input', name='demo_qualified_token')), 1)
        self.assertEqual(len(doc.items('input', name='source_page', value='retail-analytics-software')), 1)
        self.assertEqual(len(doc.items('input', name='utm_source', value='google')), 1)
        self.assertEqual(len(doc.items('input', name='utm_medium', value='cpc')), 1)
        self.assertEqual(len(doc.items('input', name='utm_campaign', value='codejet_retail_analytics')), 1)
        self.assertEqual(len(doc.items('input', name='utm_content', value='inline_retail_funnel_v3')), 1)
        self.assertEqual(len(doc.items('input', name='first_name')), 1)
        self.assertEqual(len(doc.items('input', name='last_name')), 1)
        self.assertEqual(len(doc.items('input', name='email')), 1)
        self.assertEqual(len(doc.items('input', name='company')), 1)
        self.assertEqual(len(doc.items('textarea', name='message')), 1)
        self.assertEqual(sum(1 for tag, attrs in doc.elements
                             if tag == 'script' and 'data-cj-analytics' in attrs), 1)
        self.assertIn('codejet-analytics.js', body)
        self.assertIn('www.google.com/recaptcha/api.js', body)
        self.assertEqual(len(doc.items('link', rel='canonical')), 1)
        self.assertEqual(doc.items('link', rel='canonical')[0]['href'],
                         'https://codejet.app/retail-analytics-software')
        self.assertEqual(response.headers.get('Cache-Control'), 'private, no-store')

    def test_other_search_pages_and_main_site_keep_original_layout(self):
        for path in ('/', '/retail-reporting-automation', '/retail-data-questions', '/demo'):
            with self.subTest(path=path):
                response = self.client.get(path, base_url='https://codejet.app')
                self.assertEqual(response.status_code, 200)
                body = response.get_data(as_text=True)
                self.assertNotIn('codejet-retail-refresh.css', body)
                self.assertNotIn('cj-refresh-headline', body)
                self.assertNotIn('class="cj-retail-refresh"', body)

    def test_refreshed_css_only_exists_in_retained_page_assets(self):
        response = self.client.get('/static/assets/css/codejet-retail-refresh.css')
        self.assertEqual(response.status_code, 200)
        body = response.get_data(as_text=True)
        self.assertIn('.cj-retail-refresh', body)
        self.assertIn('.cj-refresh-headline .cj-refresh-red', body)
        self.assertIn('max-width: 740px', body)


if __name__ == '__main__':
    unittest.main()
