import { require } from "./framework/require.js";

let registerPageScript;

document.addEventListener('DOMContentLoaded', function () {
    let activeScrollspies;

    // init materialize
    const mCollapsible = M.Collapsible.init(document.querySelectorAll('.collapsible'), {
        onOpenStart: elem => elem.classList.add('open'),
        onCloseStart: elem => elem.classList.remove('open')
    });
    const mSidenav = M.Sidenav.init(document.querySelectorAll('.sidenav'), {});

    // page injection logic
    const contentElem = document.querySelector('#content .container');
    const titleElem = document.getElementById('title');
    const headElem = document.getElementById('header');
    const stylesheetsElem = document.querySelector('head');

    function onClick(e) {
        injectPage(e.currentTarget.hash.substring(1));
        if (e.currentTarget.id === 'logo-link') {
            e.currentTarget.parentElement.classList.remove('active');
            document.getElementById('about').parentElement.classList.add('active');
        }
    }

    function updateActiveTab(elem) {
        location.hash = elem.hash;
        document.querySelectorAll('#nav-mobile li').forEach(elem => {
            if (!elem.classList.contains('open')) {
                elem.classList.remove('active');
            }
        });
        while (elem.id !== 'nav-mobile') {
            if (elem.tagName === 'LI') {
                elem.classList.add('active');
            } else if (elem.classList.contains('collapsible') && !elem.children[0].classList.contains('open')) {
                elem.M_Collapsible.close();
                elem.M_Collapsible.open();
            }
            elem = elem.parentElement;
        }
    }

    let injectSeq = 0;

    async function injectPage(pagePath) {
        const navElem = document.getElementById(pagePath);
        if (!navElem) return;
        const seq = ++injectSeq;
        updateActiveTab(navElem);
        const title = pagePath.substring(pagePath.lastIndexOf('/') + 1);
        const path = pagePath.substring(0, pagePath.lastIndexOf('/') + 1) + title;
        const componentPath = `pages/${path}/${title}`;

        // inject html
        const pageBody = await require(componentPath, 'html');
        if (seq !== injectSeq) return; // a newer navigation superseded this one
        contentElem.innerHTML = pageBody.innerHTML;
        activeScrollspies?.forEach(scrollspy => scrollspy.destroy());
        activeScrollspies = M.ScrollSpy.init(document.querySelectorAll('.scrollspy'), {});
        headElem.scrollIntoView(true);

        // disable cached stylesheets
        Array.from(document.getElementsByClassName('page-stylesheet'))
            .forEach((stylesheet) => stylesheet.disabled = true);

        // inject css OR re-enable cached css
        const pageStylesheet = document.getElementById(`${componentPath}-stylesheet`);
        if (pageStylesheet) {
            pageStylesheet.disabled = false;
        } else {
            const pageStyle = await require(componentPath, 'css');
            stylesheetsElem.appendChild(pageStyle);
        }

        // inject js
        const pageModule = await require(componentPath);
        if (seq !== injectSeq) return; // a newer navigation superseded this one
        pageModule.page?.onInit();

        // inject page title
        titleElem.innerText = pageModule.title;
    }

    document.querySelectorAll('#nav-mobile a.menu-item').forEach(elem => {
        elem.addEventListener('click', e => onClick(e));
    });

    // A reload can keep a section anchor that the page's own table of contents set (#engine,
    // #autoplay, ...); those name no nav entry, so inject the default page instead of leaving
    // the content pane empty.
    const initialPage = location.hash.substring(1);
    injectPage(document.getElementById(initialPage) ? initialPage : 'settings/general');
});