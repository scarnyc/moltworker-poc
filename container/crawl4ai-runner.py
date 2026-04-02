#!/usr/bin/env python3
"""
Crawl4AI runner — standalone Python script invoked by local-tools.js via stdin JSON.

Connects to Browserbase via CDP (no local Chromium) and extracts content using
one of four modes: markdown, css_selector, regex, or llm.

Input (stdin JSON):
    {"url": "...", "mode": "markdown", "css_schema": null, "regex_patterns": null,
     "llm_instruction": null, "wait_for": null, "page_timeout_ms": 30000}

Output (stdout JSON):
    {"success": true, "content": "...", "metadata": {...}, "error": null}

Environment:
    BROWSERBASE_API_KEY     — required
    BROWSERBASE_PROJECT_ID  — required (unused by CDP URL but kept for session tracking)
    OPENAI_API_KEY          — required for llm mode (routed through Worker LLM proxy)
    OPENAI_API_BASE         — required for llm mode (Worker LLM proxy endpoint)
"""

import json
import os
import sys
import time

def main():
    start_time = time.monotonic()

    # Read input from stdin
    try:
        raw_input = sys.stdin.read()
        params = json.loads(raw_input)
    except Exception as e:
        json.dump({
            "success": False,
            "content": None,
            "metadata": {},
            "error": f"Invalid input JSON: {type(e).__name__}: {e}"
        }, sys.stdout)
        return

    url = params.get("url", "")
    mode = params.get("mode", "markdown")
    css_schema = params.get("css_schema")
    regex_patterns = params.get("regex_patterns")
    llm_instruction = params.get("llm_instruction")
    wait_for = params.get("wait_for")
    page_timeout_ms = params.get("page_timeout_ms", 30000)

    # Validate required env vars
    api_key = os.environ.get("BROWSERBASE_API_KEY")
    if not api_key:
        json.dump({
            "success": False,
            "content": None,
            "metadata": {"url": url, "mode": mode},
            "error": "BROWSERBASE_API_KEY not set in environment"
        }, sys.stdout)
        return

    # Suppress crawl4ai stdout noise by redirecting to devnull during import
    old_stdout = sys.stdout
    devnull = open(os.devnull, "w")
    sys.stdout = devnull
    try:
        from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig, CacheMode
    except ImportError as e:
        sys.stdout = old_stdout
        devnull.close()
        json.dump({
            "success": False,
            "content": None,
            "metadata": {"url": url, "mode": mode},
            "error": f"crawl4ai not installed: {e}"
        }, sys.stdout)
        return
    finally:
        sys.stdout = old_stdout
        devnull.close()

    # Build extraction strategy based on mode
    extraction_strategy = None

    if mode == "css_selector":
        if not css_schema:
            json.dump({
                "success": False,
                "content": None,
                "metadata": {"url": url, "mode": mode},
                "error": "css_schema is required for css_selector mode"
            }, sys.stdout)
            return
        try:
            from crawl4ai.extraction_strategy import JsonCssExtractionStrategy
            extraction_strategy = JsonCssExtractionStrategy(css_schema)
        except Exception as e:
            json.dump({
                "success": False,
                "content": None,
                "metadata": {"url": url, "mode": mode},
                "error": f"Failed to create CSS extraction strategy: {type(e).__name__}: {e}"
            }, sys.stdout)
            return

    elif mode == "regex":
        if not regex_patterns or not isinstance(regex_patterns, dict):
            json.dump({
                "success": False,
                "content": None,
                "metadata": {"url": url, "mode": mode},
                "error": "regex_patterns (dict of {label: pattern}) is required for regex mode"
            }, sys.stdout)
            return
        try:
            from crawl4ai.extraction_strategy import RegexExtractionStrategy
            # 0.8.x API uses custom={"label": "pattern"} dict
            extraction_strategy = RegexExtractionStrategy(custom=regex_patterns)
        except Exception as e:
            json.dump({
                "success": False,
                "content": None,
                "metadata": {"url": url, "mode": mode},
                "error": f"Failed to create regex extraction strategy: {type(e).__name__}: {e}"
            }, sys.stdout)
            return

    elif mode == "llm":
        if not llm_instruction:
            json.dump({
                "success": False,
                "content": None,
                "metadata": {"url": url, "mode": mode},
                "error": "llm_instruction is required for llm mode"
            }, sys.stdout)
            return
        openai_key = os.environ.get("OPENAI_API_KEY")
        if not openai_key:
            json.dump({
                "success": False,
                "content": None,
                "metadata": {"url": url, "mode": mode},
                "error": "OPENAI_API_KEY not set — required for LLM extraction"
            }, sys.stdout)
            return
        try:
            from crawl4ai.extraction_strategy import LLMExtractionStrategy
            llm_kwargs = {
                "provider": "openai/gpt-4o-mini",
                "api_token": openai_key,
                "instruction": llm_instruction,
            }
            # Route through Worker LLM proxy if OPENAI_API_BASE is set
            openai_base = os.environ.get("OPENAI_API_BASE")
            if openai_base:
                llm_kwargs["base_url"] = openai_base
            extraction_strategy = LLMExtractionStrategy(**llm_kwargs)
        except Exception as e:
            json.dump({
                "success": False,
                "content": None,
                "metadata": {"url": url, "mode": mode},
                "error": f"Failed to create LLM extraction strategy: {type(e).__name__}: {e}"
            }, sys.stdout)
            return

    elif mode != "markdown":
        json.dump({
            "success": False,
            "content": None,
            "metadata": {"url": url, "mode": mode},
            "error": f"Unknown extraction mode: {mode}. Supported: markdown, css_selector, regex, llm"
        }, sys.stdout)
        return

    # Build configs
    cdp_url = f"wss://connect.browserbase.com?apiKey={api_key}"
    browser_config = BrowserConfig(cdp_url=cdp_url)

    crawler_kwargs = {
        "cache_mode": CacheMode.BYPASS,
        "wait_until": "domcontentloaded",
        "page_timeout": page_timeout_ms,
    }

    if wait_for:
        crawler_kwargs["wait_for"] = f"css:{wait_for}"

    if extraction_strategy:
        crawler_kwargs["extraction_strategy"] = extraction_strategy

    run_config = CrawlerRunConfig(**crawler_kwargs)

    # Execute crawl
    import asyncio

    async def do_crawl():
        async with AsyncWebCrawler(config=browser_config) as crawler:
            result = await crawler.arun(url=url, config=run_config)
            return result

    try:
        # Suppress any crawl4ai noise during execution
        old_stdout = sys.stdout
        devnull2 = open(os.devnull, "w")
        sys.stdout = devnull2
        try:
            result = asyncio.run(do_crawl())
        finally:
            sys.stdout = old_stdout
            devnull2.close()

        crawl_time_ms = int((time.monotonic() - start_time) * 1000)

        # Extract content based on mode
        if mode == "markdown":
            content = result.markdown or ""
        elif extraction_strategy:
            content = result.extracted_content or ""
        else:
            content = result.markdown or ""

        html_length = len(result.html) if result.html else 0

        json.dump({
            "success": True,
            "content": content,
            "metadata": {
                "url": url,
                "mode": mode,
                "content_length": len(content),
                "crawl_time_ms": crawl_time_ms,
                "html_length": html_length,
            },
            "error": None
        }, sys.stdout)

    except Exception as e:
        crawl_time_ms = int((time.monotonic() - start_time) * 1000)
        err_msg = f"{type(e).__name__}: {e}"
        # Scrub potential credential leaks from error messages (CDP URL contains API key)
        if api_key and api_key in err_msg:
            err_msg = err_msg.replace(api_key, "[REDACTED]")
        json.dump({
            "success": False,
            "content": None,
            "metadata": {
                "url": url,
                "mode": mode,
                "crawl_time_ms": crawl_time_ms,
            },
            "error": err_msg
        }, sys.stdout)


if __name__ == "__main__":
    try:
        main()
    except BaseException as e:
        # Catch fatal errors (SyntaxError, KeyboardInterrupt, SystemExit, etc.)
        # and always produce valid JSON output per contract with local-tools.js
        json.dump({
            "success": False,
            "content": None,
            "metadata": {},
            "error": f"Fatal: {type(e).__name__}: {e}"
        }, sys.stdout)
        sys.exit(1)
